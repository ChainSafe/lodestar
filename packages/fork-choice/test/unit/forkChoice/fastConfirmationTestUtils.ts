import {fromHexString} from "@chainsafe/ssz";
import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView, computeEpochAtSlot} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {
  FastConfirmationContext,
  FastConfirmationSnapshot,
  IFastConfirmationStore,
} from "../../../src/forkChoice/fastConfirmation/types.js";
import {ExecutionStatus, PayloadStatus, ProtoBlock} from "../../../src/index.js";

export const ZERO_ROOT = rootFromNumber(0);

export function rootFromNumber(n: number): RootHex {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

export function checkpoint(epoch: Epoch, rootHex: RootHex): {epoch: Epoch; root: Uint8Array; rootHex: RootHex} {
  return {epoch, root: fromHexString(rootHex), rootHex};
}

export function makeBlock(
  slot: number,
  parentRoot: RootHex,
  opts: Partial<
    Pick<
      ProtoBlock,
      | "blockRoot"
      | "executionStatus"
      | "justifiedEpoch"
      | "justifiedRoot"
      | "unrealizedJustifiedEpoch"
      | "unrealizedJustifiedRoot"
      | "payloadStatus"
    >
  > = {}
): ProtoBlock {
  const blockRoot = opts.blockRoot ?? rootFromNumber(slot);
  const executionStatus = opts.executionStatus ?? ExecutionStatus.PreMerge;
  const block = {
    slot: slot as Slot,
    blockRoot,
    parentRoot,
    stateRoot: blockRoot,
    targetRoot: blockRoot,
    justifiedEpoch: opts.justifiedEpoch ?? 0,
    justifiedRoot: opts.justifiedRoot ?? ZERO_ROOT,
    finalizedEpoch: 0,
    finalizedRoot: ZERO_ROOT,
    unrealizedJustifiedEpoch: opts.unrealizedJustifiedEpoch ?? 0,
    unrealizedJustifiedRoot: opts.unrealizedJustifiedRoot ?? ZERO_ROOT,
    unrealizedFinalizedEpoch: 0,
    unrealizedFinalizedRoot: ZERO_ROOT,
    parentBlockHash: null,
    payloadStatus: opts.payloadStatus ?? PayloadStatus.FULL,
    timeliness: false,
    importedTimely: false,
    ptcTimeliness: false,
    proposerIndex: 0,
  };

  if (executionStatus === ExecutionStatus.PreMerge) {
    return {
      ...block,
      executionPayloadBlockHash: null,
      executionStatus,
      dataAvailabilityStatus: DataAvailabilityStatus.PreData,
    };
  }

  return {
    ...block,
    executionPayloadBlockHash: blockRoot,
    executionPayloadNumber: 0,
    executionPayloadGasLimit: 0,
    executionStatus,
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,
  };
}

export function makeState(
  validatorCount: number,
  balancePerValidator: number,
  committeeSlots: Slot[],
  slashedIndices: ValidatorIndex[] = [],
  inactiveIndices: ValidatorIndex[] = []
): IBeaconStateView {
  const balances = new Uint16Array(Array.from({length: validatorCount}, () => balancePerValidator));
  const allIndices = Uint32Array.from(Array.from({length: validatorCount}, (_, i) => i as ValidatorIndex));
  const slashed = new Set<ValidatorIndex>(slashedIndices);
  const inactive = new Set<ValidatorIndex>(inactiveIndices);
  const activeIndices = allIndices.filter((i) => !inactive.has(i));
  const zeroInactiveBalances = balances.map((balance, i) => (slashed.has(i) || inactive.has(i) ? 0 : balance));
  // Committees keep inactive validators: they come from the head state, which can differ from the
  // state a balance source is read from.
  const committees = new Map<Slot, Uint32Array>(committeeSlots.map((slot) => [slot, allIndices]));
  const slot = (committeeSlots.length > 0 ? Math.max(...committeeSlots) : 0) as Slot;

  const state = {
    slot,
    epoch: computeEpochAtSlot(slot),
    effectiveBalanceIncrements: balances,
    getEffectiveBalanceIncrementsZeroInactive: () => zeroInactiveBalances,
    getCurrentShuffling: () => ({activeIndices}) as {activeIndices: Uint32Array},
    getBeaconCommitteeCountPerSlot: () => 1,
    getShufflingDecisionRoot: () => "0x00",
    getBeaconCommittee: (slot: Slot) => committees.get(slot) ?? allIndices,
    getValidator: (index: ValidatorIndex) => ({
      slashed: slashed.has(index),
      activationEpoch: 0,
      exitEpoch: inactive.has(index) ? 0 : FAR_FUTURE_EPOCH,
    }),
    validatorCount,
    processSlots: (nextSlot: Slot) => ({
      ...state,
      slot: nextSlot,
      epoch: computeEpochAtSlot(nextSlot),
    }),
  } as unknown as IBeaconStateView;

  return state;
}

export function makeStore(
  confirmedRoot: RootHex,
  previousObservedRoot: RootHex,
  currentObservedRoot: RootHex,
  previousObservedEpoch: Epoch,
  currentObservedEpoch: Epoch,
  previousSlotHead: RootHex,
  currentSlotHead: RootHex,
  state: IBeaconStateView,
  opts: {
    previousGreatestUnrealizedRoot?: RootHex;
    previousGreatestUnrealizedEpoch?: Epoch;
    previousObservedBalances?: Uint16Array;
    currentObservedBalances?: Uint16Array;
    previousGreatestUnrealizedBalances?: Uint16Array;
  } = {}
): IFastConfirmationStore {
  const balances = state.effectiveBalanceIncrements;
  return {
    previousEpochObservedJustifiedCheckpoint: checkpoint(previousObservedEpoch, previousObservedRoot),
    currentEpochObservedJustifiedCheckpoint: checkpoint(currentObservedEpoch, currentObservedRoot),
    previousEpochGreatestUnrealizedCheckpoint: checkpoint(
      opts.previousGreatestUnrealizedEpoch ?? currentObservedEpoch,
      opts.previousGreatestUnrealizedRoot ?? currentObservedRoot
    ),
    confirmedRoot,
    previousEpochObservedJustifiedBalances: opts.previousObservedBalances ?? balances,
    currentEpochObservedJustifiedBalances: opts.currentObservedBalances ?? balances,
    previousEpochGreatestUnrealizedBalances:
      opts.previousGreatestUnrealizedBalances ?? opts.currentObservedBalances ?? balances,
    previousSlotHead,
    currentSlotHead,
    stateGetter: () => state,
    shufflingGetter: () => null,
  };
}

export function makeContext(
  currentSlot: Slot,
  headRoot: RootHex,
  blocks: ProtoBlock[],
  latestMessages: Map<ValidatorIndex, {root: RootHex; epoch: Epoch; payloadStatus?: PayloadStatus}>,
  unrealizedCheckpoint: {epoch: Epoch; rootHex: RootHex},
  state: IBeaconStateView,
  equivocatingIndices: ValidatorIndex[] = [],
  unrealizedBalances: Uint16Array = state.effectiveBalanceIncrements
): FastConfirmationContext {
  const blocksByRoot = new Map(blocks.map((block) => [block.blockRoot, block]));
  const equivocating = new Set(equivocatingIndices);

  return {
    config: {
      CONFIRMATION_BYZANTINE_THRESHOLD: 25,
      PROPOSER_SCORE_BOOST: 40,
    },
    getCurrentSlot: () => currentSlot,
    getHead: () => blocksByRoot.get(headRoot) ?? nullBlock(headRoot),
    getBlock: (root: RootHex) => blocksByRoot.get(root) ?? null,
    getAncestor: (root: RootHex, slot: Slot) => {
      let current = blocksByRoot.get(root);
      while (current && current.slot > slot) {
        current = blocksByRoot.get(current.parentRoot);
      }
      if (!current || current.slot !== slot) {
        throw new Error(`ancestor not found for ${root} at slot ${slot}`);
      }
      return current.blockRoot;
    },
    isDescendant: (ancestor: RootHex, descendant: RootHex) => {
      let current = blocksByRoot.get(descendant);
      while (current) {
        if (current.blockRoot === ancestor) return true;
        if (current.blockRoot === ZERO_ROOT) return false;
        current = blocksByRoot.get(current.parentRoot);
      }
      return false;
    },
    getLatestMessage: (validatorIndex: ValidatorIndex) => {
      const message = latestMessages.get(validatorIndex);
      if (!message) return null;
      return {
        root: message.root,
        epoch: message.epoch,
        payloadStatus: message.payloadStatus ?? PayloadStatus.FULL,
        executionStatus: blocksByRoot.get(message.root)?.executionStatus ?? ExecutionStatus.PreMerge,
      };
    },
    getParentNodePayloadStatus: (blockRoot: RootHex) => {
      const block = blocksByRoot.get(blockRoot);
      const parent = block && blocksByRoot.get(block.parentRoot);
      return parent ? parent.payloadStatus : null;
    },
    getUnrealizedJustified: () => ({
      checkpoint: checkpoint(unrealizedCheckpoint.epoch, unrealizedCheckpoint.rootHex),
      balances: unrealizedBalances,
    }),
    getFinalizedCheckpoint: () => checkpoint(0, ZERO_ROOT),
    getEquivocatingIndices: () => equivocating,
    getTrackedVotesCount: () => latestMessages.size,
  };
}

export function makeSnapshot(
  currentSlot: Slot,
  currentEpoch: Epoch,
  headRoot: RootHex,
  confirmedRoot: RootHex,
  confirmedSlot: Slot | null,
  confirmedEpoch: Epoch | null,
  finalizedRoot: RootHex,
  observedJustifiedRoot: RootHex,
  observedJustifiedEpoch: Epoch,
  headUnrealizedRoot: RootHex | null,
  headUnrealizedEpoch: Epoch | null
): FastConfirmationSnapshot {
  return {
    currentSlot,
    currentEpoch,
    headRoot,
    confirmedRoot,
    confirmedEpoch,
    confirmedSlot,
    observedJustified: checkpoint(observedJustifiedEpoch, observedJustifiedRoot),
    headUnrealized:
      headUnrealizedRoot !== null && headUnrealizedEpoch !== null
        ? checkpoint(headUnrealizedEpoch, headUnrealizedRoot)
        : null,
    finalizedRoot,
  };
}

export function nullBlock(root: RootHex): ProtoBlock {
  return makeBlock(0, ZERO_ROOT, {blockRoot: root});
}

export function latestMessagesFor(
  validatorCount: number,
  voteRoot: RootHex,
  epoch: Epoch,
  count: number = validatorCount
): Map<ValidatorIndex, {root: RootHex; epoch: Epoch}> {
  const latestMessages = new Map<ValidatorIndex, {root: RootHex; epoch: Epoch}>();
  for (let i = 0; i < count; i++) {
    latestMessages.set(i, {root: voteRoot, epoch});
  }
  return latestMessages;
}
