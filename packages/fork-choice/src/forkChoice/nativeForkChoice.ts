import {ChainForkConfig} from "@lodestar/config";
import bindings from "@lodestar/native";
import {
  type BalanceSource,
  type BlockSummary,
  type KeepHeadReason,
  NODES_PER_BLOCK,
  NO_BLOCK,
  NO_NODE,
  ExecutionStatus as NativeExecutionStatus,
  PayloadStatus as NativePayloadStatus,
  ForkChoice as NativeStore,
  type VerdictResult as NativeVerdictResult,
} from "@lodestar/native/fork-choice";
import {SLOTS_PER_EPOCH, isForkPostFulu, isForkPostIzar} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  EffectiveBalanceIncrements,
  IBeaconStateView,
  ZERO_HASH,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  getAttesterSlashableIndices,
  isExecutionBlockBodyType,
  isStatePostBellatrix,
} from "@lodestar/state-transition";
import {
  AttesterSlashing,
  BeaconBlock,
  IndexedAttestation,
  Root,
  RootHex,
  Slot,
  isGloasBeaconBlock,
  phase0,
  ssz,
} from "@lodestar/types";
import {Logger, fromHex, isAdversarialSlot, toRootHex, withObservedDuration} from "@lodestar/utils";
import {ForkChoiceMetrics} from "../metrics.js";
import {ProtoArrayError, ProtoArrayErrorCode} from "../protoArray/errors.js";
import {
  BlockExecutionStatus,
  ExecutionStatus,
  HEX_ZERO_HASH,
  LVHExecResponse,
  LVHInvalidJudged,
  LVHNotAppliedReason,
  LVHVerdictResult,
  PayloadExecutionStatus,
  PayloadStatus,
  ProtoBlock,
  ProtoNode,
  PtcQuorum,
  getPtcVerdict,
  isGloasBlock,
} from "../protoArray/interface.js";
import {DEFAULT_PRUNE_THRESHOLD} from "../protoArray/protoArray.js";
import {ForkChoiceError, ForkChoiceErrorCode, InvalidAttestationCode, InvalidBlockCode} from "./errors.js";
import {FastConfirmationSteps, type IFastConfirmationSpecStore} from "./fastConfirmation/fastConfirmationRule.js";
import {getForkChoiceIndices} from "./fastConfirmation/utils.js";
import {ForkChoiceOpts, UpdateAndGetHeadOpt, UpdateHeadOpt} from "./forkChoice.js";
import {
  AncestorResult,
  AncestorStatus,
  CheckpointWithBalance,
  EpochDifference,
  IForkChoice,
  NotReorgedReason,
  ShouldOverrideForkChoiceUpdateResult,
} from "./interface.js";
import {
  CheckpointWithHex,
  FinalizedBlockDependentRoots,
  IForkChoiceStore,
  IzarForkBalances,
  JustifiedBalances,
  applyIzarForkBalances,
  equalCheckpointWithHex,
  toCheckpointWithHex,
} from "./store.js";

/** The anchor of a fork choice store: a block and the facts of its post-state */
export type NativeForkChoiceAnchor = {
  /** The anchor block's default variant: FULL before Gloas, PENDING from Gloas on */
  block: ProtoBlock;
  /** Slot of the anchor state, at or after the anchor block's slot */
  stateSlot: Slot;
  genesisTime: number;
  genesisValidatorsRoot: Root;
  /** The anchor state's `current_justified_checkpoint` */
  justifiedCheckpoint: phase0.Checkpoint;
  /** The anchor state's `finalized_checkpoint` */
  finalizedCheckpoint: phase0.Checkpoint;
  /** The anchor block's own payload: the bid's `block_hash` from Gloas on. Null before the merge */
  payloadBlockHash: Root | null;
  /** The anchor block's Gloas bid `parent_block_hash` */
  bidParentBlockHash: Root | null;
  /**
   * Set when the anchor is not finalized: the store then starts at `justifiedCheckpoint` and
   * `finalizedCheckpoint` instead of at the anchor. Stand-ins for the anchor's ancestors, oldest
   * first from the finalized block, holding both checkpoint blocks. Only `blockRoot` and `slot`
   * reach the store; a stand-in is Gloas iff its slot is.
   */
  unfinalizedAncestors?: ProtoBlock[];
};

const PTC_VOTED = 1;
const PTC_PAYLOAD_PRESENT = 2;
const PTC_BLOB_DATA_AVAILABLE = 4;

const KEEP_HEAD_REASONS: Record<KeepHeadReason, NotReorgedReason> = {
  head_timely: NotReorgedReason.HeadBlockIsTimely,
  shuffling_not_stable: NotReorgedReason.NotShufflingStable,
  not_ffg_competitive: NotReorgedReason.NotFFGCompetitive,
  finalization_not_ok: NotReorgedReason.ChainLongUnfinality,
  parent_not_previous_slot: NotReorgedReason.ParentBlockDistanceMoreThanOneSlot,
  not_proposing_on_time: NotReorgedReason.NotProposingOnTime,
  not_proposing_next_slot: NotReorgedReason.ReorgMoreThanOneSlot,
  proposer_boost_not_worn_off: NotReorgedReason.ProposerBoostNotWornOff,
  head_not_weak: NotReorgedReason.HeadBlockNotWeak,
  parent_not_strong: NotReorgedReason.ParentBlockNotStrong,
};

const NOT_APPLIED_REASONS: Record<
  Exclude<NativeVerdictResult, "applied">,
  Exclude<LVHNotAppliedReason, LVHNotAppliedReason.Error>
> = {
  unknown_lvh: LVHNotAppliedReason.UnknownLVH,
  already_applied: LVHNotAppliedReason.AlreadyApplied,
  contradiction: LVHNotAppliedReason.Contradiction,
  unusable_lvh: LVHNotAppliedReason.UnusableLVH,
  nothing_to_invalidate: LVHNotAppliedReason.NothingToInvalidate,
};

const EXECUTION_STATUS_FROM_NATIVE: Record<number, ExecutionStatus> = {
  [NativeExecutionStatus.PreMerge]: ExecutionStatus.PreMerge,
  [NativeExecutionStatus.Valid]: ExecutionStatus.Valid,
  [NativeExecutionStatus.Syncing]: ExecutionStatus.Syncing,
  [NativeExecutionStatus.Invalid]: ExecutionStatus.Invalid,
};

const EXECUTION_STATUS_TO_NATIVE = {
  [ExecutionStatus.PreMerge]: NativeExecutionStatus.PreMerge,
  [ExecutionStatus.Valid]: NativeExecutionStatus.Valid,
  [ExecutionStatus.Syncing]: NativeExecutionStatus.Syncing,
  [ExecutionStatus.Invalid]: NativeExecutionStatus.Invalid,
};

type NativeScores = {weights: BigUint64Array; attestationScores: BigUint64Array; bestChildren: Uint32Array};

/**
 * `IForkChoice` on the Zig fork choice store (`src/fork_choice`).
 *
 * The native store owns the block tree, the votes and every decision. This class owns what the
 * rest of the node reads: one `ProtoBlock` per fork choice node, indexed by the store's node ids,
 * and the checkpoints mirrored into `fcStore` so its events fire. Beacon states never cross into
 * the store; it asks for justified balances and committees through the provider callbacks.
 *
 * Behaviour that follows the spec the store is written against:
 * - a finalized anchor is both the justified and the finalized checkpoint
 * - `prune` drops every block that does not descend from the finalized block
 * - the store always applies the proposer boost, so `proposerBoost: false` is rejected
 * - an unfinalized anchor's ancestors are stand-ins known by root and slot only, with no payload:
 *   the safe and finalized block hashes stay zero until the store has imported those blocks
 * - justified balances arrive with inactive and slashed validators zeroed, so `is_head_weak` counts such
 *   an equivocator at its head state balance, where the spec reads the justified state's
 * - the native fast confirmation rule reports no reasons, so its `reorgs` and `restarts` metrics stay zero
 */
export class NativeForkChoice implements IForkChoice {
  private readonly store: NativeStore;
  /** By node id. A pre-Gloas block has its single FULL variant in the PENDING slot */
  private nodes: (ProtoBlock | undefined)[] = [];
  /** By block index: the node id the block hangs from, undefined for the root block */
  private parentNodes: (number | undefined)[] = [];
  private blockIndexByRoot = new Map<RootHex, number>();
  private head: ProtoBlock;
  /** Slot of the last `updateHead()`, as `ForkChoice.updateHeadSlot` */
  private updateHeadSlot = 0;
  private pruneThreshold = DEFAULT_PRUNE_THRESHOLD;
  private previousProposerBoostRoot: RootHex = HEX_ZERO_HASH;
  private queuedAttestationsPreviousSlot = 0;
  private voteChangesTotal = 0;
  /** Post-state of the block being imported, the fallback source of justified balances */
  private importingState: IBeaconStateView | null = null;
  /** Balances the provider last handed to the store, for the checkpoint they belong to */
  private providedBalances: CheckpointWithBalance | null = null;
  /** Balances of a justified block advanced to the Izar fork */
  private izarForkBalances: IzarForkBalances | null = null;
  /**
   * Balances of the unrealized justified checkpoints fast confirmation can still ask for, keyed by
   * checkpoint. Used when the checkpoint state is not in memory.
   */
  private readonly observedJustifiedBalances = new Map<string, EffectiveBalanceIncrements>();
  private scores: NativeScores | null = null;

  private readonly fastConfirmation: boolean;
  private fastConfirmationPaused = false;

  constructor(
    private readonly config: ChainForkConfig,
    private readonly fcStore: IForkChoiceStore,
    anchor: NativeForkChoiceAnchor,
    readonly metrics: ForkChoiceMetrics | null,
    private readonly opts?: ForkChoiceOpts,
    private readonly logger?: Logger
  ) {
    if (opts?.proposerBoost === false) {
      throw Error("The native fork choice always applies proposer boost");
    }

    const {block} = anchor;
    const anchorHasPayload = anchor.payloadBlockHash !== null && !ssz.Root.equals(anchor.payloadBlockHash, ZERO_HASH);
    this.store = new NativeStore(
      new bindings.BeaconConfig(config, anchor.genesisValidatorsRoot),
      anchor.genesisTime,
      {
        root: fromHex(block.blockRoot),
        parentRoot: fromHex(block.parentRoot),
        slot: block.slot,
        stateSlot: anchor.stateSlot,
        proposerIndex: block.proposerIndex,
        stateRoot: fromHex(block.stateRoot),
        justifiedCheckpoint: anchor.justifiedCheckpoint,
        finalizedCheckpoint: anchor.finalizedCheckpoint,
        unrealizedJustifiedCheckpoint: anchor.justifiedCheckpoint,
        unrealizedFinalizedCheckpoint: anchor.finalizedCheckpoint,
        payloadBlockHash: anchor.payloadBlockHash ?? undefined,
        bidParentBlockHash: anchor.bidParentBlockHash ?? undefined,
        // A Gloas payload is only judged when its envelope arrives
        executionStatus: !anchorHasPayload
          ? NativeExecutionStatus.PreMerge
          : isGloasBlock(block)
            ? NativeExecutionStatus.Syncing
            : EXECUTION_STATUS_TO_NATIVE[block.executionStatus],
        validatorCount: fcStore.justified.balances.length,
      },
      {
        justifiedBalances: (epoch, root) => this.provideJustifiedBalances(epoch, root),
        slotCommitteeMembers: (root, slot) => this.provideSlotCommitteeMembers(root, slot),
        stateBalanceIncrements: (root, justifiedEpoch, justifiedRoot) =>
          this.provideStateBalanceIncrements(root, justifiedEpoch, justifiedRoot),
        ...(opts?.fastConfirmation
          ? {
              checkpointBalanceSource: (epoch: number, root: Uint8Array) =>
                this.provideCheckpointBalanceSource(epoch, root),
              pulledUpBalanceSource: (root: Uint8Array, epoch: number) =>
                this.providePulledUpBalanceSource(root, epoch),
            }
          : {}),
      },
      anchor.unfinalizedAncestors?.map((ancestor) => ({root: fromHex(ancestor.blockRoot), slot: ancestor.slot}))
    );
    this.fastConfirmation = opts?.fastConfirmation === true;
    const ancestors = anchor.unfinalizedAncestors ?? [];
    for (const [blockIndex, ancestor] of ancestors.entries()) {
      this.insertBlock(blockIndex, ancestor);
    }
    this.insertBlock(ancestors.length, block);

    // Bring the clock up to the slot the caller starts at; the anchor may be older
    this.store.onTick(this.store.timeAtSlotMs(Math.max(fcStore.currentSlot, this.store.currentSlot)));
    this.fcStore.currentSlot = this.store.currentSlot;
    this.syncCheckpoints();
    this.head = this.updateHead();

    if (this.fastConfirmation) {
      this.recordUnrealizedJustifiedBalances();
      this.fcStore.confirmedRoot = toRootHex(this.store.confirmedRoot);
      metrics?.fastConfirmation.paused.set(0);
    }

    metrics?.forkChoice.votes.addCollect(() => {
      metrics.forkChoice.votes.set(this.store.voteCount);
      metrics.forkChoice.queuedAttestations.set(this.queuedAttestationsPreviousSlot);
      metrics.forkChoice.balancesLength.set(this.fcStore.justified.balances.length);
      metrics.forkChoice.nodes.set(this.nodeCount());
      metrics.forkChoice.indices.set(this.blockIndexByRoot.size);
    });
  }

  // Head

  getHeadRoot(): RootHex {
    return this.getHead().blockRoot;
  }

  getHead(): ProtoBlock {
    return this.head;
  }

  updateHead(): ProtoBlock {
    this.previousProposerBoostRoot = this.getProposerBoostRoot();
    const head = this.storeHead();
    this.head = head;
    this.updateHeadSlot = this.fcStore.currentSlot;

    const computeDeltasMetrics = this.metrics?.forkChoice.computeDeltas;
    if (computeDeltasMetrics) {
      const voteChangesTotal = this.store.voteChangesTotal;
      computeDeltasMetrics.deltasCount.set(this.nodeCount());
      computeDeltasMetrics.equivocatingValidators.set(this.store.equivocatingCount);
      computeDeltasMetrics.newVoteValidators.set(voteChangesTotal - this.voteChangesTotal);
      this.voteChangesTotal = voteChangesTotal;
    }
    return head;
  }

  updateAndGetHead(opt: UpdateAndGetHeadOpt): {
    head: ProtoBlock;
    isHeadTimely?: boolean;
    notReorgedReason?: NotReorgedReason;
  } {
    if (opt.mode === UpdateHeadOpt.GetProposerHead) {
      // The tick into the proposal slot applies queued votes, which can move the head
      this.updateTime(opt.slot);
    }
    const canonicalHeadBlock = opt.mode === UpdateHeadOpt.GetPredictedProposerHead ? this.getHead() : this.updateHead();
    switch (opt.mode) {
      case UpdateHeadOpt.GetPredictedProposerHead:
        return {head: this.predictProposerHead(canonicalHeadBlock, opt.msFromSlot, opt.slot)};
      case UpdateHeadOpt.GetProposerHead: {
        const {
          proposerHead: head,
          isHeadTimely,
          notReorgedReason,
        } = this.getProposerHead(canonicalHeadBlock, opt.msFromSlot, opt.slot);
        return {head, isHeadTimely, notReorgedReason};
      }
      default:
        return {head: canonicalHeadBlock};
    }
  }

  /**
   * As `ForkChoice.shouldOverrideForkChoiceUpdate`. The spec dropped `should_override_forkchoice_update`,
   * so it reads only block facts here: the head slot's votes are still queued, and the head is assumed weak.
   */
  shouldOverrideForkChoiceUpdate(
    headBlock: ProtoBlock,
    msFromSlot: number,
    currentSlot: Slot
  ): ShouldOverrideForkChoiceUpdateResult {
    if (!this.opts?.proposerBoostReorg) {
      return {shouldOverrideFcu: false, reason: NotReorgedReason.ProposerBoostReorgDisabled};
    }
    const parentBlock = this.getParentNode(headBlock);
    if (parentBlock === undefined) {
      return {shouldOverrideFcu: false, reason: NotReorgedReason.ParentBlockNotAvailable};
    }

    const proposalSlot = headBlock.slot + 1;
    const currentTimeOk =
      headBlock.slot === currentSlot ||
      (proposalSlot === currentSlot &&
        msFromSlot <= this.config.getProposerReorgCutoffMs(this.config.getForkName(currentSlot)));
    if (currentTimeOk && this.isProposerEquivocation(headBlock)) {
      return {shouldOverrideFcu: true, parentBlock};
    }

    const reason = this.preliminaryNotReorgedReason(headBlock, parentBlock, proposalSlot);
    if (reason !== null) {
      return {shouldOverrideFcu: false, reason};
    }
    if (!currentTimeOk) {
      return {shouldOverrideFcu: false, reason: NotReorgedReason.ReorgMoreThanOneSlot};
    }
    return {shouldOverrideFcu: true, parentBlock};
  }

  /** The proposer head of the next slot, as `ForkChoice.predictProposerHead` */
  predictProposerHead(headBlock: ProtoBlock, msFromSlot: number, currentSlot: Slot): ProtoBlock {
    const result = this.shouldOverrideForkChoiceUpdate(headBlock, msFromSlot, currentSlot);
    if (!result.shouldOverrideFcu) {
      return headBlock;
    }
    this.logger?.verbose("Current head is weak. Predicting next block to be built on parent of head.", {
      slot: currentSlot,
      proposerHead: result.parentBlock.blockRoot,
      weakHead: headBlock.blockRoot,
    });
    return result.parentBlock;
  }

  /** The block-only conditions of `get_proposer_head`, null when they allow a reorg */
  private preliminaryNotReorgedReason(
    headBlock: ProtoBlock,
    parentBlock: ProtoBlock,
    slot: Slot
  ): NotReorgedReason | null {
    if (headBlock.timeliness) {
      return NotReorgedReason.HeadBlockIsTimely;
    }
    if (!isForkPostFulu(this.config.getForkName(slot)) && slot % SLOTS_PER_EPOCH === 0) {
      return NotReorgedReason.NotShufflingStable;
    }
    if (
      headBlock.unrealizedJustifiedEpoch !== parentBlock.unrealizedJustifiedEpoch ||
      headBlock.unrealizedJustifiedRoot !== parentBlock.unrealizedJustifiedRoot
    ) {
      return NotReorgedReason.NotFFGCompetitive;
    }
    if (
      computeEpochAtSlot(slot) - this.fcStore.finalizedCheckpoint.epoch >
      this.config.REORG_MAX_EPOCHS_SINCE_FINALIZATION
    ) {
      return NotReorgedReason.ChainLongUnfinality;
    }
    if (parentBlock.slot + 1 !== headBlock.slot) {
      return NotReorgedReason.ParentBlockDistanceMoreThanOneSlot;
    }
    return null;
  }

  private getParentNode(block: ProtoBlock): ProtoBlock | undefined {
    const node = this.getNodeId(block.blockRoot, block.payloadStatus);
    const parentNode = node === undefined ? undefined : this.parentNodes[Math.floor(node / NODES_PER_BLOCK)];
    return parentNode === undefined || parentNode === null ? undefined : this.nodes[parentNode];
  }

  /**
   * Spec `get_proposer_head`. Fork choice is first brought to `slot` if it is behind. `msFromSlot`
   * is how far into `slot` the proposer is; the store takes it as an argument rather than a tick,
   * so from there its clock and head cache stay where they are.
   */
  getProposerHead(
    headBlock: ProtoBlock,
    msFromSlot: number,
    slot: Slot
  ): {proposerHead: ProtoBlock; isHeadTimely: boolean; notReorgedReason?: NotReorgedReason} {
    const result = this.getHonestProposerHead(headBlock, msFromSlot, slot);

    // ADVERSARIAL (devnet test only): same override as ForkChoice.getProposerHead
    if (
      this.opts?.adversarialReorgBuildOnParentInLastSlot &&
      isAdversarialSlot(this.opts.adversarialActiveSlots, slot) &&
      slot % SLOTS_PER_EPOCH === SLOTS_PER_EPOCH - 1 &&
      headBlock.slot === slot - 1
    ) {
      const parentBlock = this.getParentNode(headBlock);
      if (parentBlock !== undefined && parentBlock.blockRoot !== result.proposerHead.blockRoot) {
        this.logger?.warn("ADVERSARIAL: reorg.buildOnParentInLastSlot", {
          slot,
          parentRoot: parentBlock.blockRoot,
          orphanedRoot: headBlock.blockRoot,
        });
        return {proposerHead: parentBlock, isHeadTimely: result.isHeadTimely};
      }
    }

    return result;
  }

  private getHonestProposerHead(
    headBlock: ProtoBlock,
    msFromSlot: number,
    slot: Slot
  ): {proposerHead: ProtoBlock; isHeadTimely: boolean; notReorgedReason?: NotReorgedReason} {
    const isHeadTimely = headBlock.timeliness;

    if (!this.opts?.proposerBoostReorg) {
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: NotReorgedReason.ProposerBoostReorgDisabled};
    }

    const headNode = this.getNodeId(headBlock.blockRoot, headBlock.payloadStatus);
    if (headNode === undefined) {
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: NotReorgedReason.HeadBlockNotAvailable};
    }
    if (this.parentNodes[Math.floor(headNode / NODES_PER_BLOCK)] === undefined) {
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: NotReorgedReason.ParentBlockNotAvailable};
    }

    this.updateTime(slot);
    let decision: number | KeepHeadReason;
    try {
      decision = this.store.getProposerHead(headNode, slot, Math.max(0, Math.floor(msFromSlot)));
    } catch (e) {
      // `is_head_weak` reads the head state's committees once an equivocator is known; without it, propose on the head
      if (!(e instanceof ForkChoiceError && e.type.code === ForkChoiceErrorCode.BEACON_STATE_ERROR)) throw e;
      this.logger?.warn("Proposer reorg check skipped, head state not available", {slot, head: headBlock.blockRoot}, e);
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: NotReorgedReason.HeadStateNotAvailable};
    }
    if (typeof decision === "string") {
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: KEEP_HEAD_REASONS[decision]};
    }

    const parentBlock = this.nodes[decision];
    if (parentBlock === undefined) {
      return {proposerHead: headBlock, isHeadTimely, notReorgedReason: NotReorgedReason.ParentBlockNotAvailable};
    }
    this.logger?.verbose("Performing single-slot reorg to remove current weak head", {
      slot,
      proposerHead: parentBlock.blockRoot,
      weakHead: headBlock.blockRoot,
    });
    return {proposerHead: parentBlock, isHeadTimely};
  }

  getHeads(): ProtoBlock[] {
    const {bestChildren} = this.getScores();
    const heads: ProtoBlock[] = [];
    for (const id of this.nodeIds()) {
      if (bestChildren[id] === NO_NODE) {
        heads.push(this.nodes[id] as ProtoBlock);
      }
    }
    return heads;
  }

  /** Exact Gwei weights of the leaves of the filtered block tree, for the compliance tests */
  getViableHeads(): {root: RootHex; payloadStatus: PayloadStatus; weight: bigint}[] {
    return this.store.viableHeads().map(({root, payloadStatus, weight}) => {
      const rootHex = toRootHex(root);
      const blockIndex = this.blockIndexByRoot.get(rootHex);
      const node = blockIndex === undefined ? undefined : this.nodes[blockIndex * NODES_PER_BLOCK + payloadStatus];
      if (node === undefined) {
        throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: rootHex});
      }
      return {root: rootHex, payloadStatus: node.payloadStatus, weight};
    });
  }

  getAllNodes(): ProtoNode[] {
    const ids = this.nodeIds();
    const positionById = new Map<number, number>();
    for (const [position, id] of ids.entries()) {
      positionById.set(id, position);
    }
    const {weights, attestationScores, bestChildren} = this.getScores();
    return ids.map((id) => {
      let bestDescendant = bestChildren[id];
      while (bestDescendant !== NO_NODE && bestChildren[bestDescendant] !== NO_NODE) {
        bestDescendant = bestChildren[bestDescendant];
      }
      const parent =
        id % NODES_PER_BLOCK === NativePayloadStatus.Pending
          ? this.parentNodes[Math.floor(id / NODES_PER_BLOCK)]
          : id - (id % NODES_PER_BLOCK) + NativePayloadStatus.Pending;
      return {
        ...(this.nodes[id] as ProtoBlock),
        parent: parent === undefined ? undefined : positionById.get(parent),
        weight: weights[id],
        attestationScore: attestationScores[id],
        bestChild: positionById.get(bestChildren[id]),
        bestDescendant: positionById.get(bestDescendant),
      };
    });
  }

  // Fast confirmation

  getConfirmedRoot(): RootHex {
    return this.fastConfirmation ? this.fcStore.confirmedRoot : this.fcStore.justified.checkpoint.rootHex;
  }

  getConfirmedBlock(): ProtoBlock | null {
    return this.getBlockHexDefaultStatus(this.getConfirmedRoot());
  }

  getFastConfirmationStore(): IFastConfirmationSpecStore {
    if (!this.fastConfirmation) {
      return {
        confirmedRoot: this.getConfirmedRoot(),
        previousEpochObservedJustifiedCheckpoint: this.fcStore.previousEpochObservedJustifiedCheckpoint,
        currentEpochObservedJustifiedCheckpoint: this.fcStore.currentEpochObservedJustifiedCheckpoint,
        previousEpochGreatestUnrealizedCheckpoint: this.fcStore.previousEpochGreatestUnrealizedCheckpoint,
        previousSlotHead: this.fcStore.previousSlotHead,
        currentSlotHead: this.fcStore.currentSlotHead,
      };
    }
    const fcr = this.store.fastConfirmationStore();
    return {
      confirmedRoot: this.getConfirmedRoot(),
      previousEpochObservedJustifiedCheckpoint: toCheckpointWithHex(fcr.previousEpochObservedJustifiedCheckpoint),
      currentEpochObservedJustifiedCheckpoint: toCheckpointWithHex(fcr.currentEpochObservedJustifiedCheckpoint),
      previousEpochGreatestUnrealizedCheckpoint: toCheckpointWithHex(fcr.previousEpochGreatestUnrealizedCheckpoint),
      previousSlotHead: toRootHex(fcr.previousSlotHead),
      currentSlotHead: toRootHex(fcr.currentSlotHead),
    };
  }

  resumeFastConfirmation(): void {
    this.toggleFastConfirmation(false);
  }

  pauseFastConfirmation(): void {
    this.toggleFastConfirmation(true);
  }

  private toggleFastConfirmation(paused: boolean): void {
    if (!this.fastConfirmation || paused === this.fastConfirmationPaused) return;
    this.fastConfirmationPaused = paused;
    if (paused) {
      this.resetConfirmedRoot();
      this.notifyConfirmedRoot();
    }
    this.metrics?.fastConfirmation.paused.set(paused ? 1 : 0);
    this.logger?.info(paused ? "Paused fast confirmation" : "Resumed fast confirmation", {
      slot: this.fcStore.currentSlot,
    });
  }

  /** As the TypeScript rule does, the next run starts from the finalized root, not the last confirmed one */
  private resetConfirmedRoot(): void {
    this.store.resetConfirmedRoot();
    this.fcStore.confirmedRoot = this.fcStore.finalizedCheckpoint.rootHex;
  }

  private notifyConfirmedRoot(): void {
    const confirmedRoot = this.fcStore.confirmedRoot;
    const confirmedBlock = this.getBlockHexDefaultStatus(confirmedRoot);
    if (confirmedBlock === null) {
      this.logger?.debug("Fast confirmation produced root not in fork choice", {confirmedRoot});
      return;
    }
    try {
      this.fcStore.notifyFastConfirmation?.({
        block: confirmedRoot,
        slot: confirmedBlock.slot,
        currentSlot: this.fcStore.currentSlot,
      });
    } catch (e) {
      this.logger?.debug("Fast confirmation notify failed", {slot: this.fcStore.currentSlot}, e as Error);
    }
  }

  /** Returns whether it recomputed the head */
  private runFastConfirmation(): boolean {
    if (!this.fastConfirmation) return false;

    if (this.fastConfirmationPaused) {
      this.resetConfirmedRoot();
      this.notifyConfirmedRoot();
      return false;
    }

    withObservedDuration(this.metrics?.fastConfirmation.totalDuration.startTimer(), () => {
      try {
        withObservedDuration(
          this.metrics?.fastConfirmation.stepsDuration.startTimer({step: FastConfirmationSteps.updateHead}),
          () => this.updateHead()
        );
        const previousConfirmedRoot = this.fcStore.confirmedRoot;
        withObservedDuration(
          this.metrics?.fastConfirmation.stepsDuration.startTimer({step: FastConfirmationSteps.runRules}),
          () => this.store.onFastConfirmation()
        );
        this.fcStore.confirmedRoot = toRootHex(this.store.confirmedRoot);
        this.updateFastConfirmationMetrics(previousConfirmedRoot);
      } catch (err) {
        const previousConfirmedRoot = this.fcStore.confirmedRoot;
        const finalizedRoot = this.fcStore.finalizedCheckpoint.rootHex;
        this.resetConfirmedRoot();
        if (previousConfirmedRoot !== finalizedRoot) {
          this.metrics?.fastConfirmation.resets.inc();
          this.metrics?.fastConfirmation.fallbacks.inc();
        }
        const finalizedBlock = this.getBlockHexDefaultStatus(finalizedRoot);
        if (finalizedBlock !== null) {
          this.metrics?.fastConfirmation.confirmedEpoch.set(computeEpochAtSlot(finalizedBlock.slot));
          this.metrics?.fastConfirmation.slot.set(finalizedBlock.slot);
        }
        this.logger?.warn(
          "Fast confirmation failed, reverting to finalized",
          {
            slot: this.fcStore.currentSlot,
            head: this.head.blockRoot,
            previousConfirmedRoot,
            confirmedRoot: finalizedRoot,
          },
          err as Error
        );
      }
    });

    this.notifyConfirmedRoot();
    return true;
  }

  private updateFastConfirmationMetrics(previousConfirmedRoot: RootHex): void {
    const metrics = this.metrics?.fastConfirmation;
    if (!metrics) return;
    const confirmedRoot = this.fcStore.confirmedRoot;
    const confirmedBlock = this.getBlockHexDefaultStatus(confirmedRoot);
    if (confirmedBlock !== null) {
      metrics.confirmedEpoch.set(computeEpochAtSlot(confirmedBlock.slot));
      metrics.slot.set(confirmedBlock.slot);
    }
    if (confirmedRoot !== previousConfirmedRoot) {
      const previousBlock = this.getBlockHexDefaultStatus(previousConfirmedRoot);
      if (previousBlock !== null && confirmedBlock !== null && confirmedBlock.slot < previousBlock.slot) {
        metrics.resets.inc();
      }
      if (confirmedRoot === this.fcStore.finalizedCheckpoint.rootHex) {
        metrics.fallbacks.inc();
      }
    }
    metrics.votesTracked.set(this.store.voteCount);
  }

  // Checkpoints and time

  getFinalizedCheckpoint(): CheckpointWithHex {
    return this.fcStore.finalizedCheckpoint;
  }

  getJustifiedCheckpoint(): CheckpointWithHex {
    return this.fcStore.justified.checkpoint;
  }

  getJustifiedTotalBalanceIncrements(): number {
    return this.fcStore.justified.totalBalance;
  }

  getUnrealizedJustifiedCheckpoint(): CheckpointWithHex {
    return this.fcStore.unrealizedJustified.checkpoint;
  }

  getUnrealizedFinalizedCheckpoint(): CheckpointWithHex {
    return this.fcStore.unrealizedFinalizedCheckpoint;
  }

  getFinalizedCheckpointSlot(): Slot {
    return computeStartSlotAtEpoch(this.fcStore.finalizedCheckpoint.epoch);
  }

  getProposerBoostRoot(): RootHex {
    return toRootHex(this.store.proposerBoostRoot);
  }

  getPreviousProposerBoostRoot(): RootHex {
    return this.previousProposerBoostRoot;
  }

  getTime(): Slot {
    return this.fcStore.currentSlot;
  }

  updateTime(currentSlot: Slot): void {
    while (this.fcStore.currentSlot < currentSlot) {
      const slot = this.fcStore.currentSlot + 1;
      this.mutated();
      const queuedVoteCount = this.store.queuedVoteCount;
      this.store.onTick(this.store.timeAtSlotMs(slot));
      this.queuedAttestationsPreviousSlot = queuedVoteCount - this.store.queuedVoteCount;
      this.fcStore.currentSlot = slot;
      const didUpdateCheckpoints = this.syncCheckpoints();
      if (didUpdateCheckpoints) {
        // Throw before fast confirmation, which swallows head computation errors
        const justified = this.fcStore.justified.checkpoint;
        if (this.getBlockHexDefaultStatus(justified.rootHex)?.executionStatus === ExecutionStatus.Invalid) {
          throw new ForkChoiceError({
            code: ForkChoiceErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS,
            epoch: justified.epoch,
            root: justified.rootHex,
          });
        }
      }
      const didRecomputeHead = this.runFastConfirmation();
      // The tick applies queued votes, drops the proposer boost and, at an epoch boundary, pulls up
      // checkpoints. Each can move the head before the next block arrives
      if (!didRecomputeHead) {
        this.updateHead();
      }
    }
  }

  setIzarForkBalances(justifiedRoot: RootHex, forkBalances: JustifiedBalances): void {
    this.mutated();
    this.izarForkBalances = {...forkBalances, rootHex: justifiedRoot};
    if (applyIzarForkBalances(this.config, this.fcStore, this.izarForkBalances)) {
      this.store.reloadJustifiedBalances();
    }
  }

  /** Mirrors the store's checkpoints into `fcStore`, whose setters emit the chain events */
  private syncCheckpoints(): boolean {
    const checkpoints = this.store.checkpoints();
    let updated = false;

    const unrealizedJustified = toCheckpointWithHex(checkpoints.unrealizedJustified);
    if (!equalCheckpointWithHex(unrealizedJustified, this.fcStore.unrealizedJustified.checkpoint)) {
      // Captured while the block's state is at hand: the epoch boundary tick that realizes this
      // checkpoint has no state to fall back to
      this.fcStore.unrealizedJustified = {...this.balancesOf(unrealizedJustified), checkpoint: unrealizedJustified};
      this.recordUnrealizedJustifiedBalances();
    }
    const unrealizedFinalized = toCheckpointWithHex(checkpoints.unrealizedFinalized);
    if (!equalCheckpointWithHex(unrealizedFinalized, this.fcStore.unrealizedFinalizedCheckpoint)) {
      this.fcStore.unrealizedFinalizedCheckpoint = unrealizedFinalized;
    }

    const justified = toCheckpointWithHex(checkpoints.justified);
    if (!equalCheckpointWithHex(justified, this.fcStore.justified.checkpoint)) {
      this.fcStore.justified = {...this.balancesOf(justified), checkpoint: justified};
      updated = true;
    }
    const finalized = toCheckpointWithHex(checkpoints.finalized);
    if (!equalCheckpointWithHex(finalized, this.fcStore.finalizedCheckpoint)) {
      this.fcStore.finalizedBlockDependentRoots = this.computeFinalizedBlockDependentRoots(finalized.rootHex);
      this.fcStore.finalizedCheckpoint = finalized;
      updated = true;
    }
    if (applyIzarForkBalances(this.config, this.fcStore, this.izarForkBalances)) {
      this.store.reloadJustifiedBalances();
      updated = true;
    }
    return updated;
  }

  /** Keeps the unrealized justified balances, and drops those fast confirmation can no longer ask for */
  private recordUnrealizedJustifiedBalances(): void {
    if (!this.fastConfirmation) return;
    const {checkpoint, balances} = this.fcStore.unrealizedJustified;
    this.observedJustifiedBalances.set(checkpointKey(checkpoint), balances);
    const fcr = this.store.fastConfirmationStore();
    const referenced = new Set(
      [
        fcr.previousEpochObservedJustifiedCheckpoint,
        fcr.currentEpochObservedJustifiedCheckpoint,
        fcr.previousEpochGreatestUnrealizedCheckpoint,
      ].map((observed) => checkpointKey(toCheckpointWithHex(observed)))
    );
    referenced.add(checkpointKey(checkpoint));
    for (const key of this.observedJustifiedBalances.keys()) {
      if (!referenced.has(key)) this.observedJustifiedBalances.delete(key);
    }
  }

  private balancesOf(checkpoint: CheckpointWithHex): JustifiedBalances {
    // The justified balances first, only those are replaced at the Izar fork
    for (const known of [this.fcStore.justified, this.providedBalances, this.fcStore.unrealizedJustified]) {
      if (known !== null && equalCheckpointWithHex(known.checkpoint, checkpoint)) {
        return known;
      }
    }
    if (this.importingState === null) {
      // The anchor's balances are the ones the store was created with
      if (this.blockIndexByRoot.size === 0) return this.fcStore.justified;
      throw Error(`No balances for justified checkpoint ${checkpoint.epoch} ${checkpoint.rootHex}`);
    }
    return this.fcStore.justifiedBalancesGetter(checkpoint, this.importingState);
  }

  private provideJustifiedBalances(epoch: number, root: Uint8Array): EffectiveBalanceIncrements {
    // The store hands out a view of its own memory, valid for this call only
    const checkpoint = toCheckpointWithHex({epoch, root: root.slice()});
    this.providedBalances = {...this.balancesOf(checkpoint), checkpoint};
    return this.providedBalances.balances;
  }

  /** The state of block `root`, which `is_head_weak` reads; the head and the boosted block's parent are cached */
  private blockState(root: Uint8Array): IBeaconStateView {
    const blockRoot = toRootHex(root);
    const block = this.getDefaultNode(blockRoot);
    const state = block === undefined ? null : this.fcStore.stateGetter({stateRoot: block.stateRoot});
    if (state === null) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.BEACON_STATE_ERROR,
        error: Error(`Missing state for isHeadWeak, blockRoot=${blockRoot}`),
      });
    }
    return state;
  }

  private provideStateBalanceIncrements(
    root: Uint8Array,
    justifiedEpoch: number,
    justifiedRoot: Uint8Array
  ): EffectiveBalanceIncrements {
    const {effectiveBalanceIncrements} = this.blockState(root);
    if (!isForkPostIzar(this.config.getForkName(this.fcStore.currentSlot))) return effectiveBalanceIncrements;
    const justified = toCheckpointWithHex({epoch: justifiedEpoch, root: justifiedRoot.slice()});
    const coreIncrements = new Uint16Array(effectiveBalanceIncrements.length);
    for (const index of this.balancesOf(justified).core ?? []) {
      coreIncrements[index] = effectiveBalanceIncrements[index];
    }
    return coreIncrements;
  }

  private provideSlotCommitteeMembers(root: Uint8Array, slot: Slot): Uint32Array {
    const state = this.blockState(root);
    const committeeCount = state.getBeaconCommitteeCountPerSlot(computeEpochAtSlot(slot));
    let memberCount = 0;
    for (let index = 0; index < committeeCount; index++) {
      memberCount += state.getBeaconCommittee(slot, index).length;
    }
    const members = new Uint32Array(memberCount);
    let offset = 0;
    for (let index = 0; index < committeeCount; index++) {
      const committee = state.getBeaconCommittee(slot, index);
      members.set(committee, offset);
      offset += committee.length;
    }
    return members;
  }

  private provideCheckpointBalanceSource(epoch: number, root: Uint8Array): BalanceSource {
    const checkpoint = toCheckpointWithHex({epoch, root: root.slice()});
    const state = this.fcStore.stateGetter({checkpoint});
    if (state) return balanceSourceOf(state);
    // As the TypeScript rule does, fall back to the balances captured with the checkpoint
    const balances = this.observedJustifiedBalances.get(checkpointKey(checkpoint));
    if (balances === undefined) {
      throw Error(`No balances for observed justified checkpoint ${checkpoint.epoch} ${checkpoint.rootHex}`);
    }
    const activeIndices: number[] = [];
    for (let i = 0; i < balances.length; i++) {
      if (balances[i] > 0) activeIndices.push(i);
    }
    return {
      effectiveBalanceIncrements: balances,
      zeroInactiveIncrements: balances,
      activeIndices: Uint32Array.from(activeIndices),
    };
  }

  private providePulledUpBalanceSource(root: Uint8Array, epoch: number): BalanceSource {
    const blockRoot = toRootHex(root);
    const block = this.getDefaultNode(blockRoot);
    const headState = block === undefined ? null : this.fcStore.stateGetter({stateRoot: block.stateRoot});
    if (!headState) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.BEACON_STATE_ERROR,
        error: Error(`Missing state for fast confirmation, blockRoot=${blockRoot}`),
      });
    }
    const state = headState.epoch < epoch ? headState.processSlots(computeStartSlotAtEpoch(epoch)) : headState;
    return balanceSourceOf(state);
  }

  // Handlers

  onBlock(
    block: BeaconBlock,
    state: IBeaconStateView,
    receiveDelayMs: number,
    importDelayMs: number,
    _currentSlot: Slot,
    executionStatus: BlockExecutionStatus,
    dataAvailabilityStatus: DataAvailabilityStatus
  ): ProtoBlock {
    const {parentRoot, slot} = block;
    const parentRootHex = toRootHex(parentRoot);
    const bid = isGloasBeaconBlock(block) ? block.body.signedExecutionPayloadBid.message : null;
    const parentHashHex = bid === null ? null : toRootHex(bid.parentBlockHash);
    const parentBlock = this.getParent(parentRootHex, parentHashHex);
    if (parentBlock === null) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {code: InvalidBlockCode.UNKNOWN_PARENT, root: parentRootHex, hash: parentHashHex},
      });
    }

    const blockRoot = this.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block);
    const blockRootHex = toRootHex(blockRoot);
    const justifiedCheckpoint = toCheckpointWithHex(state.currentJustifiedCheckpoint);
    const finalizedCheckpoint = toCheckpointWithHex(state.finalizedCheckpoint);
    const blockEpoch = computeEpochAtSlot(slot);

    // The parent's unrealized checkpoints carry over when the block cannot change them, see
    // `ForkChoice.onBlock`
    let unrealizedJustifiedCheckpoint: CheckpointWithHex;
    let unrealizedFinalizedCheckpoint: CheckpointWithHex;
    if (
      block.body.proposerSlashings.length === 0 &&
      block.body.attesterSlashings.length === 0 &&
      parentBlock.unrealizedJustifiedEpoch === blockEpoch &&
      parentBlock.unrealizedFinalizedEpoch + 1 === blockEpoch
    ) {
      unrealizedJustifiedCheckpoint = {
        epoch: parentBlock.unrealizedJustifiedEpoch,
        root: fromHex(parentBlock.unrealizedJustifiedRoot),
        rootHex: parentBlock.unrealizedJustifiedRoot,
      };
      unrealizedFinalizedCheckpoint = {
        epoch: parentBlock.unrealizedFinalizedEpoch,
        root: fromHex(parentBlock.unrealizedFinalizedRoot),
        rootHex: parentBlock.unrealizedFinalizedRoot,
      };
    } else {
      const unrealized = state.computeUnrealizedCheckpoints();
      unrealizedJustifiedCheckpoint = toCheckpointWithHex(unrealized.justifiedCheckpoint);
      unrealizedFinalizedCheckpoint = toCheckpointWithHex(unrealized.finalizedCheckpoint);
    }

    const hasPayload =
      bid === null &&
      isExecutionBlockBodyType(block.body) &&
      isStatePostBellatrix(state) &&
      state.isExecutionStateType &&
      state.isExecutionEnabled(block);
    const payload = hasPayload && isExecutionBlockBodyType(block.body) ? block.body.executionPayload : null;
    if (bid === null && payload === null && executionStatus !== ExecutionStatus.PreMerge) {
      throw Error(`Invalid pre-merge execution status: expected: ${ExecutionStatus.PreMerge}, got ${executionStatus}`);
    }
    if ((bid !== null || payload !== null) && executionStatus === ExecutionStatus.PreMerge) {
      throw Error(`Invalid post-merge execution status: got ${executionStatus}`);
    }

    const payloadBlockHash = bid?.blockHash ?? payload?.blockHash;
    const summary: BlockSummary = {
      root: blockRoot,
      parentRoot,
      slot,
      proposerIndex: block.proposerIndex,
      stateRoot: block.stateRoot,
      justifiedCheckpoint,
      finalizedCheckpoint,
      unrealizedJustifiedCheckpoint,
      unrealizedFinalizedCheckpoint,
      payloadBlockHash,
      bidParentBlockHash: bid?.parentBlockHash,
      // A zero hash is no payload, and a Gloas payload is only judged when its envelope arrives
      executionStatus:
        payloadBlockHash === undefined || ssz.Root.equals(payloadBlockHash, ZERO_HASH)
          ? NativeExecutionStatus.PreMerge
          : bid !== null
            ? NativeExecutionStatus.Syncing
            : EXECUTION_STATUS_TO_NATIVE[executionStatus],
      arrivalMsIntoSlot: Math.max(0, Math.floor(receiveDelayMs)),
      validatorCount: state.validatorCount,
    };

    let blockIndex: number;
    this.mutated();
    this.importingState = state;
    try {
      blockIndex = this.store.onBlock(summary);
    } catch (e) {
      throw this.toInvalidBlockError(e, block, blockRootHex, payloadBlockHash, parentRootHex, parentHashHex);
    } finally {
      // Checkpoints the store adopted during the call are mirrored while the state is at hand
      this.syncCheckpoints();
      this.importingState = null;
    }

    const [timeliness, ptcTimeliness] = this.store.blockTimeliness(blockIndex);
    const targetSlot = computeStartSlotAtEpoch(blockEpoch);
    const targetRoot = slot === targetSlot ? blockRoot : state.getBlockRootAtSlot(targetSlot);
    const fork = this.config.getForkName(slot);
    const protoBlock: ProtoBlock = {
      slot,
      blockRoot: blockRootHex,
      parentRoot: parentRootHex,
      targetRoot: toRootHex(targetRoot),
      stateRoot: toRootHex(block.stateRoot),
      timeliness,
      ptcTimeliness,
      importedTimely: this.fcStore.currentSlot === slot && importDelayMs < this.config.getAttestationDueMs(fork),
      proposerIndex: block.proposerIndex,

      justifiedEpoch: justifiedCheckpoint.epoch,
      justifiedRoot: justifiedCheckpoint.rootHex,
      finalizedEpoch: finalizedCheckpoint.epoch,
      finalizedRoot: finalizedCheckpoint.rootHex,
      unrealizedJustifiedEpoch: unrealizedJustifiedCheckpoint.epoch,
      unrealizedJustifiedRoot: unrealizedJustifiedCheckpoint.rootHex,
      unrealizedFinalizedEpoch: unrealizedFinalizedCheckpoint.epoch,
      unrealizedFinalizedRoot: unrealizedFinalizedCheckpoint.rootHex,

      ...(parentHashHex !== null
        ? {
            // Until its payload arrives a Gloas block reports the parent payload its bid builds on
            executionPayloadBlockHash: parentHashHex,
            executionPayloadNumber:
              parentBlock.executionPayloadBlockHash === null ? 0 : parentBlock.executionPayloadNumber,
            executionPayloadGasLimit:
              parentBlock.executionPayloadBlockHash === null ? 0 : parentBlock.executionPayloadGasLimit,
            executionStatus: executionStatus as ExecutionStatus.Valid | ExecutionStatus.Syncing,
            dataAvailabilityStatus,
          }
        : payload !== null
          ? {
              executionPayloadBlockHash: toRootHex(payload.blockHash),
              executionPayloadNumber: payload.blockNumber,
              executionPayloadGasLimit: payload.gasLimit,
              executionStatus: executionStatus as ExecutionStatus.Valid | ExecutionStatus.Syncing,
              dataAvailabilityStatus,
            }
          : {
              executionPayloadBlockHash: null,
              executionStatus: ExecutionStatus.PreMerge,
              dataAvailabilityStatus: DataAvailabilityStatus.PreData,
            }),

      payloadStatus: parentHashHex !== null ? PayloadStatus.PENDING : PayloadStatus.FULL,
      parentBlockHash: parentHashHex,
    };

    this.insertBlock(blockIndex, protoBlock);
    this.refreshExecutionStatuses();
    return {...(this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock)};
  }

  onAttestation(attestation: IndexedAttestation, _attDataRoot: string, forceImport?: boolean): void {
    const {data, attestingIndices} = attestation;
    // The spec aliases the zero hash to genesis; such votes carry no information
    if (ssz.Root.equals(data.beaconBlockRoot, ZERO_HASH)) {
      return;
    }
    if (attestingIndices.length === 0) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_ATTESTATION,
        err: {code: InvalidAttestationCode.EMPTY_AGGREGATION_BITFIELD},
      });
    }

    this.mutated();
    try {
      this.store.onAttestation(
        data.slot,
        data.index,
        data.beaconBlockRoot,
        data.target.epoch,
        data.target.root,
        Uint32Array.from(attestingIndices),
        forceImport === true
      );
    } catch (e) {
      throw this.toInvalidAttestationError(e, data);
    }
  }

  onAttesterSlashing(slashing: AttesterSlashing): void {
    const {attestation1, attestation2} = slashing;
    this.mutated();
    this.store.onAttesterSlashing(
      attestation1.data,
      Uint32Array.from(attestation1.attestingIndices),
      attestation2.data,
      Uint32Array.from(attestation2.attestingIndices)
    );
    for (const validatorIndex of getAttesterSlashableIndices(slashing)) {
      this.fcStore.equivocatingIndices.add(validatorIndex);
    }
  }

  notifyPtcMessages(
    blockRoot: RootHex,
    slot: Slot,
    ptcIndices: number[],
    payloadPresent: boolean,
    blobDataAvailable: boolean
  ): void {
    const before = this.getPtcQuorum(blockRoot);
    if (before === null) {
      return;
    }
    this.mutated();
    this.store.onPtcVotes(fromHex(blockRoot), slot, Uint16Array.from(ptcIndices), payloadPresent, blobDataAvailable);
    const after = this.getPtcQuorum(blockRoot);
    if (after === null) {
      return;
    }
    const verdict = getPtcVerdict(after);
    if (verdict === null || verdict === getPtcVerdict(before)) {
      return;
    }

    this.metrics?.forkChoice.ptcQuorum.inc({verdict: verdict ? "true" : "false"});
    this.logger?.verbose("PTC quorum reached", {slot, blockRoot, verdict, ...after});
    this.fcStore.notifyPtcQuorum?.({blockRoot, slot, verdict, ...after});
  }

  onExecutionPayload(
    blockRoot: RootHex,
    executionPayloadBlockHash: RootHex,
    executionPayloadNumber: number,
    executionPayloadGasLimit: number,
    executionStatus: PayloadExecutionStatus,
    dataAvailabilityStatus: DataAvailabilityStatus
  ): void {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    const pendingNode =
      blockIndex === undefined ? undefined : this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending];
    if (blockIndex === undefined || pendingNode === undefined) {
      throw new ProtoArrayError({code: ProtoArrayErrorCode.UNKNOWN_BLOCK, root: blockRoot});
    }
    if (!isGloasBlock(pendingNode)) {
      throw new ProtoArrayError({code: ProtoArrayErrorCode.PRE_GLOAS_BLOCK, root: blockRoot});
    }
    if (pendingNode.executionStatus === ExecutionStatus.Invalid) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {
          code: InvalidBlockCode.PARENT_EXECUTION_INVALID,
          root: pendingNode.parentRoot,
          hash: pendingNode.executionPayloadBlockHash,
        },
      });
    }
    if (this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Full] === undefined) {
      this.mutated();
      try {
        this.store.onExecutionPayload(fromHex(blockRoot), EXECUTION_STATUS_TO_NATIVE[executionStatus]);
      } catch (e) {
        throw toPayloadDeliveryError(e, blockRoot, executionPayloadBlockHash);
      }
      this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Full] = {
        ...pendingNode,
        payloadStatus: PayloadStatus.FULL,
        executionStatus,
        executionPayloadBlockHash,
        executionPayloadNumber,
        executionPayloadGasLimit,
        dataAvailabilityStatus,
      };
      this.refreshExecutionStatuses();
    }

    // Unlike ForkChoice, a same-slot refresh also counts the votes received since the last updateHead()
    if (this.fcStore.currentSlot === this.updateHeadSlot) {
      this.head = this.storeHead();
    } else {
      this.updateHead();
    }
  }

  validateLatestHash(execResponse: LVHExecResponse): LVHVerdictResult {
    this.mutated();
    let verdict: NativeVerdictResult;
    try {
      verdict =
        execResponse.executionStatus === ExecutionStatus.Valid
          ? this.store.onPayloadValid(fromHex(execResponse.latestValidExecHash))
          : this.store.onPayloadInvalid(
              fromHex(execResponse.invalidateFromBlockRoot),
              fromHex(execResponse.invalidateFromBlockHash),
              execResponse.latestValidExecHash === null ? undefined : fromHex(execResponse.latestValidExecHash),
              execResponse.judged === LVHInvalidJudged.FromBlock ? "from_block" : "child_payload"
            );
    } catch (e) {
      return {applied: false, reason: LVHNotAppliedReason.Error, error: e as Error};
    }
    if (verdict !== "applied") {
      return {applied: false, reason: NOT_APPLIED_REASONS[verdict]};
    }
    this.refreshExecutionStatuses();
    return {applied: true};
  }

  /**
   * Brings every node's `executionStatus` in line with the store, which derives it per node.
   * Returns whether any status changed.
   */
  private refreshExecutionStatuses(): boolean {
    const statuses = this.store.executionStatuses();
    let changed = false;
    for (let id = 0; id < this.nodes.length; id++) {
      const node = this.nodes[id];
      if (node === undefined || node.executionPayloadBlockHash === null) continue;
      const status = EXECUTION_STATUS_FROM_NATIVE[statuses[id]];
      // A node past the merge with no payload left to judge below it stands on validated ground
      const executionStatus = status === ExecutionStatus.PreMerge ? ExecutionStatus.Valid : status;
      if (node.executionStatus !== executionStatus) changed = true;
      node.executionStatus = executionStatus;
    }
    return changed;
  }

  prune(finalizedRoot: RootHex): ProtoBlock[] {
    const finalizedIndex = this.blockIndexByRoot.get(finalizedRoot);
    if (finalizedIndex === undefined) {
      throw new ProtoArrayError({code: ProtoArrayErrorCode.FINALIZED_NODE_UNKNOWN, root: finalizedRoot});
    }
    // A lagging archive job; the job for the current root prunes once its sweep has listed what prune drops
    if (finalizedRoot !== this.fcStore.finalizedCheckpoint.rootHex) {
      return [];
    }
    if (finalizedIndex < this.pruneThreshold) {
      return [];
    }

    this.mutated();
    const remap = this.store.prune();
    if (remap === undefined) {
      return [];
    }

    const removed: ProtoBlock[] = [];
    const nodes: (ProtoBlock | undefined)[] = [];
    const parentNodes: (number | undefined)[] = [];
    const blockIndexByRoot = new Map<RootHex, number>();
    for (const id of this.nodeIds()) {
      const node = this.nodes[id] as ProtoBlock;
      const blockIndex = remap[Math.floor(id / NODES_PER_BLOCK)];
      if (blockIndex === NO_BLOCK) {
        removed.push(node);
        continue;
      }
      nodes[blockIndex * NODES_PER_BLOCK + (id % NODES_PER_BLOCK)] = node;
      blockIndexByRoot.set(node.blockRoot, blockIndex);
    }
    for (const [oldIndex, blockIndex] of remap.entries()) {
      const parentNode = this.parentNodes[oldIndex];
      if (blockIndex === NO_BLOCK || parentNode === undefined) continue;
      const parentIndex = remap[Math.floor(parentNode / NODES_PER_BLOCK)];
      parentNodes[blockIndex] =
        parentIndex === NO_BLOCK ? undefined : parentIndex * NODES_PER_BLOCK + (parentNode % NODES_PER_BLOCK);
    }
    this.nodes = nodes;
    this.parentNodes = parentNodes;
    this.blockIndexByRoot = blockIndexByRoot;
    return removed;
  }

  setPruneThreshold(threshold: number): void {
    this.pruneThreshold = threshold;
  }

  // Payload timeliness committee

  getPTCVotes(blockRootHex: RootHex): (boolean | null)[] | null {
    const votes = this.ptcVotesOf(blockRootHex);
    return votes === null ? null : Array.from(votes, (vote) => (vote & PTC_PAYLOAD_PRESENT) !== 0);
  }

  getPTCVoteCounts(blockRootHex: RootHex): {
    attesterCount: number;
    payloadPresentCount: number;
    dataAvailableCount: number;
  } | null {
    const votes = this.ptcVotesOf(blockRootHex);
    if (votes === null) return null;
    let attesterCount = 0;
    let payloadPresentCount = 0;
    let dataAvailableCount = 0;
    for (const vote of votes) {
      if (vote & PTC_VOTED) attesterCount++;
      if (vote & PTC_PAYLOAD_PRESENT) payloadPresentCount++;
      if (vote & PTC_BLOB_DATA_AVAILABLE) dataAvailableCount++;
    }
    return {attesterCount, payloadPresentCount, dataAvailableCount};
  }

  getPtcQuorum(blockRootHex: RootHex): PtcQuorum | null {
    const votes = this.ptcVotesOf(blockRootHex);
    const counts = this.getPTCVoteCounts(blockRootHex);
    if (votes === null || counts === null) return null;
    const threshold = Math.floor(votes.length / 2);
    const majority = (yes: number): boolean | null => {
      if (yes > threshold) return true;
      if (counts.attesterCount - yes > threshold) return false;
      return null;
    };
    return {
      payloadPresent: majority(counts.payloadPresentCount),
      blobDataAvailable: majority(counts.dataAvailableCount),
    };
  }

  getPayloadTimelinessVotes(blockRootHex: RootHex): (boolean | null)[] | null {
    const votes = this.ptcVotesOf(blockRootHex);
    return votes === null
      ? null
      : Array.from(votes, (vote) => (vote & PTC_VOTED ? (vote & PTC_PAYLOAD_PRESENT) !== 0 : null));
  }

  getPayloadDataAvailabilityVotes(blockRootHex: RootHex): (boolean | null)[] | null {
    const votes = this.ptcVotesOf(blockRootHex);
    return votes === null
      ? null
      : Array.from(votes, (vote) => (vote & PTC_VOTED ? (vote & PTC_BLOB_DATA_AVAILABLE) !== 0 : null));
  }

  /** PTC votes of a Gloas block, null for an unknown or pre-Gloas root */
  private ptcVotesOf(blockRoot: RootHex): Uint8Array | null {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    const node =
      blockIndex === undefined ? undefined : this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending];
    if (blockIndex === undefined || node === undefined || !isGloasBlock(node)) {
      return null;
    }
    return this.store.ptcVotes(blockIndex);
  }

  isProposerEquivocation(block: ProtoBlock): boolean {
    const blockIndex = this.blockIndexByRoot.get(block.blockRoot);
    return blockIndex !== undefined && this.store.isProposerEquivocation(blockIndex);
  }

  shouldExtendPayload(blockRoot: RootHex): boolean {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    if (blockIndex === undefined || this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Full] === undefined) {
      return false;
    }
    return this.store.shouldExtendPayload(blockIndex);
  }

  shouldBuildOnFull(head: ProtoBlock, slot: Slot): boolean {
    if (this.isAdversarialBuildOnEmpty(head, slot)) return false;
    return this.honestShouldBuildOnFull(head, slot);
  }

  isAdversarialBuildOnEmpty(head: ProtoBlock, slot: Slot): boolean {
    return (
      this.opts?.adversarialReorgBuildOnEmpty === true &&
      isAdversarialSlot(this.opts.adversarialActiveSlots, slot) &&
      // A pre-Gloas parent has no EMPTY variant, forcing it fails block production at the fork boundary
      isGloasBlock(head) &&
      this.honestShouldBuildOnFull(head, slot)
    );
  }

  private honestShouldBuildOnFull(head: ProtoBlock, slot: Slot): boolean {
    if (head.payloadStatus === PayloadStatus.PENDING) {
      throw new Error("shouldBuildOnFull called with PENDING head");
    }
    if (!isGloasBlock(head)) {
      return true;
    }
    const headNode = this.getNodeId(head.blockRoot, head.payloadStatus);
    if (headNode === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: head.blockRoot});
    }
    return this.store.shouldBuildOnFull(headNode, slot);
  }

  // Block queries

  hasBlock(blockRoot: Root): boolean {
    return this.hasBlockHex(toRootHex(blockRoot));
  }

  hasBlockHex(blockRoot: RootHex): boolean {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    return blockIndex !== undefined && this.isFinalizedRootOrDescendant(blockIndex);
  }

  hasBlockUnsafe(blockRoot: Root): boolean {
    return this.hasBlockHexUnsafe(toRootHex(blockRoot));
  }

  hasBlockHexUnsafe(blockRoot: RootHex): boolean {
    return this.blockIndexByRoot.has(blockRoot);
  }

  hasPayloadUnsafe(blockRoot: Root): boolean {
    return this.hasPayloadHexUnsafe(toRootHex(blockRoot));
  }

  hasPayloadHexUnsafe(blockRoot: RootHex): boolean {
    return this.getNodeId(blockRoot, PayloadStatus.FULL) !== undefined;
  }

  getBlock(blockRoot: Root, payloadStatus: PayloadStatus): ProtoBlock | null {
    return this.getBlockHex(toRootHex(blockRoot), payloadStatus);
  }

  getBlockDefaultStatus(blockRoot: Root): ProtoBlock | null {
    return this.getBlockHexDefaultStatus(toRootHex(blockRoot));
  }

  getBlockHex(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoBlock | null {
    const id = this.getNodeId(blockRoot, payloadStatus);
    if (id === undefined || !this.isFinalizedRootOrDescendant(Math.floor(id / NODES_PER_BLOCK))) {
      return null;
    }
    return {...(this.nodes[id] as ProtoBlock)};
  }

  getBlockHexDefaultStatus(blockRoot: RootHex): ProtoBlock | null {
    const node = this.getDefaultNode(blockRoot);
    return node === undefined ? null : this.getBlockHex(blockRoot, node.payloadStatus);
  }

  getBlockHexAndBlockHash(blockRoot: RootHex, blockHash: RootHex): ProtoBlock | null {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    if (blockIndex === undefined) {
      return null;
    }
    const defaultNode = this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock;
    if (!isGloasBlock(defaultNode)) {
      return defaultNode.executionPayloadBlockHash === blockHash ? defaultNode : null;
    }
    for (const status of [NativePayloadStatus.Full, NativePayloadStatus.Empty]) {
      const node = this.nodes[blockIndex * NODES_PER_BLOCK + status];
      if (node !== undefined && node.executionPayloadBlockHash === blockHash) {
        return node;
      }
    }
    return null;
  }

  getJustifiedBlock(): ProtoBlock {
    return this.getExistingBlock(this.fcStore.justified.checkpoint.rootHex);
  }

  getFinalizedBlock(): ProtoBlock {
    return this.getExistingBlock(this.fcStore.finalizedCheckpoint.rootHex);
  }

  private getExistingBlock(blockRoot: RootHex): ProtoBlock {
    const block = this.getBlockHexDefaultStatus(blockRoot);
    if (block === null) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: blockRoot});
    }
    return block;
  }

  /** Counts blocks, where `ForkChoice` counts every node and so up to three per Gloas block */
  getSlotsPresent(windowStart: number): number {
    let count = 0;
    for (const blockIndex of this.blockIndexByRoot.values()) {
      if ((this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock).slot > windowStart)
        count++;
    }
    return count;
  }

  getCanonicalPayloadCounts(fromSlot: Slot, toSlot: Slot, head: ProtoBlock): {full: number; empty: number} {
    let full = 0;
    let empty = 0;
    let id = this.getNodeId(head.blockRoot, head.payloadStatus);
    while (id !== undefined) {
      const node = this.nodes[id] as ProtoBlock;
      if (node.slot < fromSlot) break;
      if (
        node.slot !== 0 &&
        node.slot <= toSlot &&
        isGloasBlock(node) &&
        node.payloadStatus !== PayloadStatus.PENDING
      ) {
        if (node.payloadStatus === PayloadStatus.FULL) full++;
        else empty++;
      }
      id = this.parentNodes[Math.floor(id / NODES_PER_BLOCK)];
    }
    return {full, empty};
  }

  getAncestor(blockRoot: RootHex, ancestorSlot: Slot): ProtoNode {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    if (blockIndex === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: blockRoot});
    }
    const id = this.store.getAncestor(blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending, ancestorSlot);
    const node = id === undefined ? undefined : this.nodes[id];
    if (id === undefined || node === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.UNKNOWN_ANCESTOR, descendantRoot: blockRoot, ancestorSlot});
    }
    const {weights, attestationScores} = this.getScores();
    return {...node, weight: weights[id], attestationScore: attestationScores[id]};
  }

  isDescendant(
    ancestorRoot: RootHex,
    ancestorPayloadStatus: PayloadStatus,
    descendantRoot: RootHex,
    descendantPayloadStatus: PayloadStatus
  ): boolean {
    const ancestorId = this.getNodeId(ancestorRoot, ancestorPayloadStatus);
    if (ancestorId === undefined) {
      return false;
    }
    const ancestorNode = this.nodes[ancestorId] as ProtoBlock;
    if (ancestorRoot === descendantRoot) {
      // The ancestor walk below starts at the parent block, so variants of the same block are compared here
      return (
        this.getNodeId(descendantRoot, descendantPayloadStatus) !== undefined &&
        (ancestorPayloadStatus === descendantPayloadStatus || ancestorPayloadStatus === PayloadStatus.PENDING)
      );
    }
    for (const node of this.iterateAncestorBlocks(descendantRoot, descendantPayloadStatus)) {
      if (node.blockRoot === ancestorNode.blockRoot) {
        return (
          node.payloadStatus === ancestorNode.payloadStatus || ancestorNode.payloadStatus === PayloadStatus.PENDING
        );
      }
      if (node.slot <= ancestorNode.slot) {
        return false;
      }
    }
    return false;
  }

  /**
   * Consumers may await between steps (regen), and a prune in between renumbers node ids, so each
   * step resolves the last yielded block again by root. The walk ends if that block was pruned.
   */
  *iterateAncestorBlocks(blockRoot: RootHex, payloadStatus: PayloadStatus): IterableIterator<ProtoBlock> {
    const startId = this.getNodeId(blockRoot, payloadStatus);
    if (startId === undefined) return;
    let node = this.nodes[startId] as ProtoBlock;
    while (true) {
      const blockIndex = this.blockIndexByRoot.get(node.blockRoot);
      if (blockIndex === undefined) return;
      const parentId = this.parentNodes[blockIndex];
      if (parentId === undefined) return;
      node = this.nodes[parentId] as ProtoBlock;
      yield node;
    }
  }

  getAllAncestorBlocks(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoBlock[] {
    const id = this.getNodeId(blockRoot, payloadStatus);
    if (id === undefined) {
      return [];
    }
    const start = this.nodes[id] as ProtoBlock;
    const ancestors = Array.from(this.iterateAncestorBlocks(blockRoot, payloadStatus));
    return start.payloadStatus === PayloadStatus.PENDING ? ancestors : [start, ...ancestors];
  }

  getAllNonAncestorBlocks(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoBlock[] {
    return this.getAllAncestorAndNonAncestorBlocks(blockRoot, payloadStatus).nonAncestors;
  }

  /**
   * `nonAncestors` are the EMPTY, FULL and pre-Gloas variants of every block that is neither on the
   * start block's chain nor descends from it. Unlike proto-array, this includes blocks imported after
   * the start block, since `prune` drops them. A PENDING start block's own EMPTY and FULL are left
   * out: its payload is undecided, and the archiver deletes FULL non-ancestors. The next run decides
   * it, including once a prune has made that block the root.
   */
  getAllAncestorAndNonAncestorBlocks(
    blockRoot: RootHex,
    payloadStatus: PayloadStatus
  ): {ancestors: ProtoBlock[]; nonAncestors: ProtoBlock[]} {
    const startId = this.getNodeId(blockRoot, payloadStatus);
    if (startId === undefined) {
      return {ancestors: [], nonAncestors: []};
    }

    const ancestorIds = new Set<number>([startId]);
    for (
      let id = this.parentNodes[Math.floor(startId / NODES_PER_BLOCK)];
      id !== undefined;
      id = this.parentNodes[Math.floor(id / NODES_PER_BLOCK)]
    ) {
      ancestorIds.add(id);
    }
    const ancestors = Array.from(ancestorIds, (id) => this.nodes[id] as ProtoBlock);

    const startBlock = Math.floor(startId / NODES_PER_BLOCK);
    const firstBlock = this.nodes[startId]?.payloadStatus === PayloadStatus.PENDING ? startBlock - 1 : startBlock;
    const nonAncestors: ProtoBlock[] = [];
    const pushVariants = (blockIndex: number): void => {
      for (const status of [NativePayloadStatus.Full, NativePayloadStatus.Empty, NativePayloadStatus.Pending]) {
        const id = blockIndex * NODES_PER_BLOCK + status;
        const node = this.nodes[id];
        if (node !== undefined && node.payloadStatus !== PayloadStatus.PENDING && !ancestorIds.has(id)) {
          nonAncestors.push(node);
        }
      }
    };
    for (let blockIndex = firstBlock; blockIndex >= 0; blockIndex--) {
      pushVariants(blockIndex);
    }
    const descendants = new Set<number>([startBlock]);
    const blockCount = Math.ceil(this.nodes.length / NODES_PER_BLOCK);
    for (let blockIndex = startBlock + 1; blockIndex < blockCount; blockIndex++) {
      const parentId = this.parentNodes[blockIndex];
      if (parentId !== undefined && descendants.has(Math.floor(parentId / NODES_PER_BLOCK))) {
        descendants.add(blockIndex);
      } else {
        pushVariants(blockIndex);
      }
    }
    return {ancestors, nonAncestors};
  }

  getAllAncestorAndNonAncestorBlocksDefaultStatus(blockRoot: RootHex): {
    ancestors: ProtoBlock[];
    nonAncestors: ProtoBlock[];
  } {
    const node = this.getDefaultNode(blockRoot);
    if (node === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: blockRoot});
    }
    return this.getAllAncestorAndNonAncestorBlocks(blockRoot, node.payloadStatus);
  }

  getCanonicalBlockByRoot(blockRoot: Root): ProtoBlock | null {
    const blockRootHex = toRootHex(blockRoot);
    if (blockRootHex === this.head.blockRoot) {
      return this.head;
    }
    for (const block of this.iterateAncestorBlocks(this.head.blockRoot, this.head.payloadStatus)) {
      if (block.blockRoot === blockRootHex) {
        return block;
      }
    }
    return null;
  }

  getCanonicalBlockAtSlot(slot: Slot): ProtoBlock | null {
    if (slot > this.head.slot) {
      return null;
    }
    if (slot === this.head.slot) {
      return this.head;
    }
    for (const block of this.iterateAncestorBlocks(this.head.blockRoot, this.head.payloadStatus)) {
      if (block.slot === slot) {
        return block;
      }
    }
    return null;
  }

  getCanonicalBlockClosestLteSlot(slot: Slot): ProtoBlock | null {
    if (slot >= this.head.slot) {
      return this.head;
    }
    for (const block of this.iterateAncestorBlocks(this.head.blockRoot, this.head.payloadStatus)) {
      if (slot >= block.slot) {
        return block;
      }
    }
    return null;
  }

  forwarditerateAncestorBlocks(): ProtoBlock[] {
    return this.nodeIds().map((id) => this.nodes[id] as ProtoBlock);
  }

  *forwardIterateDescendants(blockRoot: RootHex, payloadStatus: PayloadStatus): IterableIterator<ProtoBlock> {
    const startId = this.getNodeId(blockRoot, payloadStatus);
    if (startId === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: blockRoot});
    }
    // Collected before the first yield: a prune between steps renumbers node ids
    const rootsInChain = new Set([blockRoot]);
    const descendants: ProtoBlock[] = [];
    for (const id of this.nodeIds()) {
      const node = this.nodes[id] as ProtoBlock;
      if (
        Math.floor(id / NODES_PER_BLOCK) > Math.floor(startId / NODES_PER_BLOCK) &&
        rootsInChain.has(node.parentRoot)
      ) {
        rootsInChain.add(node.blockRoot);
        descendants.push(node);
      }
    }
    yield* descendants;
  }

  forwardIterateDescendantsDefaultStatus(blockRoot: RootHex): IterableIterator<ProtoBlock> {
    const node = this.getDefaultNode(blockRoot);
    if (node === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: blockRoot});
    }
    return this.forwardIterateDescendants(blockRoot, node.payloadStatus);
  }

  getBlockSummariesByParentRoot(parentRoot: RootHex): ProtoBlock[] {
    return this.defaultNodes().filter((node) => node.parentRoot === parentRoot);
  }

  getBlockSummariesAtSlot(slot: Slot): ProtoBlock[] {
    return this.defaultNodes().filter((node) => node.slot === slot);
  }

  getCommonAncestorDepth(prevBlock: ProtoBlock, newBlock: ProtoBlock): AncestorResult {
    let prevIndex = this.blockIndexByRoot.get(prevBlock.blockRoot);
    let newIndex = this.blockIndexByRoot.get(newBlock.blockRoot);
    if (
      this.getNodeId(prevBlock.blockRoot, prevBlock.payloadStatus) === undefined ||
      this.getNodeId(newBlock.blockRoot, newBlock.payloadStatus) === undefined
    ) {
      return {code: AncestorStatus.BlockUnknown};
    }

    // A parent's block index is always lower than its child's
    while (prevIndex !== undefined && newIndex !== undefined && prevIndex !== newIndex) {
      if (prevIndex > newIndex) prevIndex = this.parentBlockIndex(prevIndex);
      else newIndex = this.parentBlockIndex(newIndex);
    }
    if (prevIndex === undefined || newIndex === undefined) {
      return {code: AncestorStatus.NoCommonAncenstor};
    }

    const commonAncestor = this.nodes[prevIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock;
    if (commonAncestor.blockRoot === prevBlock.blockRoot || commonAncestor.blockRoot === newBlock.blockRoot) {
      return {code: AncestorStatus.Descendant};
    }
    return {code: AncestorStatus.CommonAncestor, depth: Math.max(newBlock.slot, prevBlock.slot) - commonAncestor.slot};
  }

  getDependentRoot(block: ProtoBlock, epochDifference: EpochDifference): RootHex {
    const beforeSlot = block.slot - (block.slot % SLOTS_PER_EPOCH) - epochDifference * SLOTS_PER_EPOCH;

    // Close to genesis the dependent root is the genesis block root
    if (beforeSlot <= 0) {
      const genesisBlock = this.nodes[NativePayloadStatus.Pending];
      if (genesisBlock === undefined || genesisBlock.slot !== 0) {
        throw Error("Genesis block not available");
      }
      return genesisBlock.blockRoot;
    }

    // Do not use getFinalizedBlock(): from syncCheckpoints the store has already finalized past
    // fcStore.finalizedCheckpoint, so getFinalizedBlock no longer returns that block
    const finalizedRoot = this.fcStore.finalizedCheckpoint.rootHex;
    const finalizedSlot = this.getDefaultNode(finalizedRoot)?.slot;
    if (finalizedSlot === undefined) {
      throw new ForkChoiceError({code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK, root: finalizedRoot});
    }
    const finalizedDependentRoots = this.fcStore.finalizedBlockDependentRoots;
    while (block.slot >= finalizedSlot) {
      if (block.slot < beforeSlot) {
        return block.blockRoot;
      }
      if (block.slot === beforeSlot) {
        return block.parentRoot;
      }

      // The dependent block is below the finalized block, which the proto-array does not hold
      if (block.blockRoot === finalizedDependentRoots?.blockRoot) {
        const epochStartSlot = block.slot - (block.slot % SLOTS_PER_EPOCH);
        if (beforeSlot === epochStartSlot) return finalizedDependentRoots.current;
        if (beforeSlot === epochStartSlot - SLOTS_PER_EPOCH) return finalizedDependentRoots.previous;
      }

      // A block at the first slot of its epoch is its own target
      const nextRoot = block.blockRoot === block.targetRoot ? block.parentRoot : block.targetRoot;
      const nextBlock = this.getDefaultNode(nextRoot);
      if (nextBlock === undefined) {
        throw Error(`No block for root ${nextRoot}`);
      }
      block = nextBlock;
    }

    throw Error(`Not found dependent root for block slot ${block.slot}, epoch difference ${epochDifference}`);
  }

  private computeFinalizedBlockDependentRoots(rootHex: RootHex): FinalizedBlockDependentRoots | null {
    const block = this.getDefaultNode(rootHex);
    if (block === undefined) return null;
    try {
      return {
        blockRoot: rootHex,
        previous: this.getDependentRoot(block, EpochDifference.previous),
        current: this.getDependentRoot(block, EpochDifference.current),
      };
    } catch {
      return null;
    }
  }

  // Node bookkeeping

  private nodeCount(): number {
    let count = 0;
    for (const node of this.nodes) {
      if (node !== undefined) count++;
    }
    return count;
  }

  private storeHead(): ProtoBlock {
    const head = this.nodes[this.store.getHead()];
    if (head === undefined) {
      throw Error("Native fork choice head has no block summary");
    }
    return head;
  }

  private mutated(): void {
    this.scores = null;
  }

  private getScores(): NativeScores {
    this.scores ??= {
      weights: this.store.weights(),
      attestationScores: this.store.attestationScores(),
      bestChildren: this.store.bestChildren(),
    };
    return this.scores;
  }

  private insertBlock(blockIndex: number, block: ProtoBlock): void {
    this.blockIndexByRoot.set(block.blockRoot, blockIndex);
    this.parentNodes[blockIndex] = this.store.parentNode(blockIndex);
    if (isGloasBlock(block)) {
      this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] = {
        ...block,
        payloadStatus: PayloadStatus.PENDING,
      };
      this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Empty] = {
        ...block,
        payloadStatus: PayloadStatus.EMPTY,
      };
    } else {
      this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] = {
        ...block,
        payloadStatus: PayloadStatus.FULL,
      };
    }
  }

  /** Ids of the existing nodes, block by block in import order: PENDING or pre-Gloas, EMPTY, FULL */
  private nodeIds(): number[] {
    const ids: number[] = [];
    for (let blockIndex = 0; blockIndex * NODES_PER_BLOCK < this.nodes.length; blockIndex++) {
      for (const status of [NativePayloadStatus.Pending, NativePayloadStatus.Empty, NativePayloadStatus.Full]) {
        if (this.nodes[blockIndex * NODES_PER_BLOCK + status] !== undefined) {
          ids.push(blockIndex * NODES_PER_BLOCK + status);
        }
      }
    }
    return ids;
  }

  /** One node per block: FULL before Gloas, PENDING from Gloas on */
  private defaultNodes(): ProtoBlock[] {
    return Array.from(
      this.blockIndexByRoot.values(),
      (blockIndex) => this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock
    );
  }

  private getDefaultNode(blockRoot: RootHex): ProtoBlock | undefined {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    return blockIndex === undefined
      ? undefined
      : this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending];
  }

  private getNodeId(blockRoot: RootHex, payloadStatus: PayloadStatus): number | undefined {
    const blockIndex = this.blockIndexByRoot.get(blockRoot);
    if (blockIndex === undefined) {
      return undefined;
    }
    if (!isGloasBlock(this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock)) {
      if (payloadStatus !== PayloadStatus.FULL) {
        throw new ProtoArrayError({code: ProtoArrayErrorCode.INVALID_NODE_INDEX, index: payloadStatus});
      }
      return blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending;
    }
    const status =
      payloadStatus === PayloadStatus.PENDING
        ? NativePayloadStatus.Pending
        : payloadStatus === PayloadStatus.EMPTY
          ? NativePayloadStatus.Empty
          : NativePayloadStatus.Full;
    const id = blockIndex * NODES_PER_BLOCK + status;
    return this.nodes[id] === undefined ? undefined : id;
  }

  private parentBlockIndex(blockIndex: number): number | undefined {
    const parentNode = this.parentNodes[blockIndex];
    return parentNode === undefined ? undefined : Math.floor(parentNode / NODES_PER_BLOCK);
  }

  /** The variant of the parent a block with this bid `parent_block_hash` builds on */
  private getParent(parentRoot: RootHex, parentBlockHash: RootHex | null): ProtoBlock | null {
    const parent = this.getDefaultNode(parentRoot);
    if (parent === undefined) {
      return null;
    }
    // A pre-Gloas parent has one variant, also for the first Gloas block
    if (parentBlockHash === null || !isGloasBlock(parent)) {
      return parent;
    }
    return this.getBlockHexAndBlockHash(parentRoot, parentBlockHash);
  }

  private isFinalizedRootOrDescendant(blockIndex: number): boolean {
    const node = this.nodes[blockIndex * NODES_PER_BLOCK + NativePayloadStatus.Pending] as ProtoBlock;
    const {epoch, rootHex} = this.fcStore.finalizedCheckpoint;
    if (
      (node.finalizedEpoch === epoch && node.finalizedRoot === rootHex) ||
      (node.justifiedEpoch === epoch && node.justifiedRoot === rootHex) ||
      (node.unrealizedFinalizedEpoch === epoch && node.unrealizedFinalizedRoot === rootHex) ||
      (node.unrealizedJustifiedEpoch === epoch && node.unrealizedJustifiedRoot === rootHex)
    ) {
      return true;
    }
    return this.store.isFinalizedDescendant(blockIndex);
  }

  // Errors

  private toInvalidBlockError(
    e: unknown,
    block: BeaconBlock,
    blockRootHex: RootHex,
    payloadBlockHash: Uint8Array | undefined,
    parentRootHex: RootHex,
    parentHashHex: RootHex | null
  ): unknown {
    const finalized = this.fcStore.finalizedCheckpoint;
    switch (nativeErrorCode(e)) {
      case "UnknownParent":
      case "ParentPayloadNotVerified":
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_BLOCK,
          err: {code: InvalidBlockCode.UNKNOWN_PARENT, root: parentRootHex, hash: parentHashHex},
        });
      case "ParentPayloadInvalid":
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_BLOCK,
          err: {code: InvalidBlockCode.PARENT_EXECUTION_INVALID, root: parentRootHex, hash: parentHashHex},
        });
      case "InvalidJustifiedPayload": {
        const justified = this.fcStore.justified.checkpoint;
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS,
          epoch: justified.epoch,
          root: justified.rootHex,
        });
      }
      case "FutureBlock":
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_BLOCK,
          err: {code: InvalidBlockCode.FUTURE_SLOT, currentSlot: this.store.currentSlot, blockSlot: block.slot},
        });
      case "BlockBeforeFinalizedSlot":
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_BLOCK,
          err: {
            code: InvalidBlockCode.FINALIZED_SLOT,
            finalizedSlot: computeStartSlotAtEpoch(finalized.epoch),
            blockSlot: block.slot,
          },
        });
      case "NotFinalizedDescendant":
        return new ForkChoiceError({
          code: ForkChoiceErrorCode.INVALID_BLOCK,
          err: {code: InvalidBlockCode.NOT_FINALIZED_DESCENDANT, finalizedRoot: finalized.rootHex},
        });
      default:
        return toPayloadDeliveryError(e, blockRootHex, toRootHex(payloadBlockHash ?? ZERO_HASH));
    }
  }

  private toInvalidAttestationError(e: unknown, data: phase0.AttestationData): unknown {
    const currentEpoch = computeEpochAtSlot(this.store.currentSlot);
    const beaconBlockRoot = toRootHex(data.beaconBlockRoot);
    const invalid = (err: ConstructorParameters<typeof ForkChoiceError>[0] & {err: unknown}): ForkChoiceError =>
      new ForkChoiceError(err);
    switch (nativeErrorCode(e)) {
      case "AttestationTargetEpochNotCurrentOrPrevious":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err:
            data.target.epoch > currentEpoch
              ? {code: InvalidAttestationCode.FUTURE_EPOCH, attestationEpoch: data.target.epoch, currentEpoch}
              : {code: InvalidAttestationCode.PAST_EPOCH, attestationEpoch: data.target.epoch, currentEpoch},
        });
      case "AttestationTargetEpochSlotMismatch":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.BAD_TARGET_EPOCH, target: data.target.epoch, slot: data.slot},
        });
      case "AttestationTargetBeforeIzar":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.PRE_IZAR_TARGET_EPOCH, targetEpoch: data.target.epoch},
        });
      case "UnknownAttestationTarget":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.UNKNOWN_TARGET_ROOT, root: toRootHex(data.target.root)},
        });
      case "UnknownAttestationBlock":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.UNKNOWN_HEAD_BLOCK, beaconBlockRoot},
        });
      case "AttestationForFutureBlock":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {
            code: InvalidAttestationCode.ATTESTS_TO_FUTURE_BLOCK,
            block: this.getDefaultNode(beaconBlockRoot)?.slot ?? data.slot,
            attestation: data.slot,
          },
        });
      case "InvalidAttestationIndex":
      case "SameSlotFullVote":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.INVALID_DATA_INDEX, index: data.index},
        });
      case "AttestationPayloadNotVerified":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {code: InvalidAttestationCode.UNKNOWN_PAYLOAD_STATUS, beaconBlockRoot},
        });
      case "AttestationTargetNotInChain":
        return invalid({
          code: ForkChoiceErrorCode.INVALID_ATTESTATION,
          err: {
            code: InvalidAttestationCode.INVALID_TARGET,
            attestation: toRootHex(data.target.root),
            local: this.getDefaultNode(beaconBlockRoot)?.targetRoot ?? HEX_ZERO_HASH,
          },
        });
      default:
        return e;
    }
  }
}

function checkpointKey(checkpoint: CheckpointWithHex): string {
  return `${checkpoint.epoch}:${checkpoint.rootHex}`;
}

function balanceSourceOf(state: IBeaconStateView): BalanceSource {
  return {
    effectiveBalanceIncrements: state.effectiveBalanceIncrements,
    zeroInactiveIncrements: state.getEffectiveBalanceIncrementsZeroInactive(),
    activeIndices: getForkChoiceIndices(state),
  };
}

/** The Zig error name of a failed native call */
function nativeErrorCode(e: unknown): string | undefined {
  return (e as {code?: string}).code;
}

/** Errors of the store rejecting a payload that a block or its envelope delivers */
function toPayloadDeliveryError(e: unknown, root: RootHex, hash: RootHex): unknown {
  switch (nativeErrorCode(e)) {
    case "PayloadInvalidToValid":
      return new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {code: InvalidBlockCode.EXECUTION_INVALID, root, hash},
      });
    case "PayloadParentMismatch":
      return new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_BLOCK,
        err: {code: InvalidBlockCode.PAYLOAD_PARENT_MISMATCH, root, hash},
      });
    default:
      return e;
  }
}
