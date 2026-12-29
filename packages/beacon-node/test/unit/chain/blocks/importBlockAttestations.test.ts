import {describe, expect, it, vi} from "vitest";
import {config} from "@lodestar/config/default";
import {ExecutionStatus, InvalidAttestationCode, UpdateHeadOpt} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView, computeEpochAtSlot} from "@lodestar/state-transition";
import {Slot, ValidatorIndex, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {importBlock} from "../../../../src/chain/blocks/importBlock.js";
import {AttestationImportOpt, FullyVerifiedBlock, ImportBlockOpts} from "../../../../src/chain/blocks/types.js";
import {BeaconChain, ChainEventEmitter, initializeForkChoice} from "../../../../src/chain/index.js";

const currentEpoch = 10;
const currentSlot = currentEpoch * SLOTS_PER_EPOCH;
const genesisRoot = new Uint8Array(32).fill(1);
const genesisCheckpoint = {epoch: 0, root: genesisRoot};
const balances = new Uint16Array(4).fill(32);

// Nothing is justified since genesis
const state = {
  forkName: ForkName.phase0,
  genesisTime: 0,
  genesisValidatorsRoot: new Uint8Array(32),
  validatorCount: balances.length,
  currentJustifiedCheckpoint: genesisCheckpoint,
  finalizedCheckpoint: genesisCheckpoint,
  computeAnchorCheckpoint: () => ({
    checkpoint: genesisCheckpoint,
    blockHeader: ssz.phase0.BeaconBlockHeader.defaultValue(),
  }),
  computeUnrealizedCheckpoints: () => ({
    justifiedCheckpoint: genesisCheckpoint,
    finalizedCheckpoint: genesisCheckpoint,
  }),
  getEffectiveBalanceIncrementsZeroInactive: () => balances,
  getBlockRootAtSlot: () => genesisRoot,
  isStateValidatorsNodesPopulated: () => true,
} as unknown as IBeaconStateView;

function toVote(slot: Slot, root: Uint8Array, attestingIndices: ValidatorIndex[]): phase0.IndexedAttestation {
  const epoch = computeEpochAtSlot(slot);
  const target = {epoch, root: epoch === 0 ? genesisRoot : root};
  return {
    attestingIndices,
    data: {slot, index: 0, beaconBlockRoot: root, source: genesisCheckpoint, target},
    signature: new Uint8Array(96),
  };
}

describe.each([
  ["ForkChoice", false],
  ["NativeForkChoice", true],
])("chain / blocks / importBlock / votes and attester slashings, %s", (_, nativeForkChoice) => {
  /** Two branches on genesis without votes, `head` only wins the tiebreak against `other` */
  async function setup() {
    const forkChoice = initializeForkChoice(
      config,
      new ChainEventEmitter(),
      currentSlot,
      state,
      true,
      {nativeForkChoice},
      () => balances,
      () => null,
      null
    );
    const trackAttesters = vi.fn();
    const chain = {
      config,
      logger: testLogger(),
      metrics: null,
      opts: {disableImportExecutionFcU: true},
      forkChoice,
      recomputeForkChoiceHead: () => forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead}).head,
      notifyHeadToExecutionEngine: BeaconChain.prototype.notifyHeadToExecutionEngine,
      unfinalizedBlockWrites: {waitForSpace: async () => {}, push: async () => {}},
      checkpointBalancesCache: {processState: () => {}},
      regen: {processState: () => {}},
      shufflingCache: {has: () => true},
      clock: {secFromSlot: () => 0, msFromSlot: () => 0, slotWithFutureTolerance: () => currentSlot},
      emitter: {listenerCount: () => 0},
      reprocessController: {onBlockImported: () => {}},
      seenAggregatedAttestations: {add: trackAttesters},
      seenBlockAttesters: {addIndices: trackAttesters},
      validatorMonitor: {registerAttestationInBlock: trackAttesters, registerImportedBlock: () => {}},
    } as unknown as BeaconChain;

    async function importTestBlock(
      slot: Slot,
      parentRoot: Uint8Array,
      votes: phase0.IndexedAttestation[] = [],
      attesterSlashings: phase0.AttesterSlashing[] = [],
      opts: ImportBlockOpts = {}
    ): Promise<Uint8Array> {
      const block = ssz.phase0.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      block.message.parentRoot = parentRoot;
      block.message.body.attestations = votes.map(({data}) => ({...ssz.phase0.Attestation.defaultValue(), data}));
      block.message.body.attesterSlashings = attesterSlashings;
      const fullyVerifiedBlock = {
        blockInput: {hasAllData: true, getBlock: () => block, getBlockSource: () => ({source: "gossip"})},
        postState: state,
        parentBlockSlot: slot - 1,
        proposerBalanceDelta: 0,
        executionStatus: ExecutionStatus.PreMerge,
        dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        indexedAttestations: votes,
        seenTimestampSec: 0,
      } as unknown as FullyVerifiedBlock;
      await importBlock.call(chain, fullyVerifiedBlock, opts);
      return ssz.phase0.BeaconBlock.hashTreeRoot(block.message);
    }

    const siblings = [await importTestBlock(1, genesisRoot), await importTestBlock(2, genesisRoot)];
    const [other, head] = siblings.sort(Buffer.compare);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(head));

    return {forkChoice, trackAttesters, importTestBlock, head, other};
  }

  it("applies the vote and then the slashing of old blocks to the head", async () => {
    const {forkChoice, trackAttesters, importTestBlock, head, other} = await setup();

    const blockWithVote = await importTestBlock(4, other, [toVote(3, other, [0])]);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(blockWithVote));
    expect(trackAttesters).not.toHaveBeenCalled();

    const slashing = ssz.phase0.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [0];
    slashing.attestation2.attestingIndices = [0];
    slashing.attestation2.data.beaconBlockRoot = head;
    await importTestBlock(5, blockWithVote, [], [slashing]);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(head));
  });

  it("keeps a newer vote if the block with an older one is imported later", async () => {
    const {forkChoice, importTestBlock, head, other} = await setup();

    const slot = 5 * SLOTS_PER_EPOCH;
    const blockWithNewerVote = await importTestBlock(slot + 1, other, [toVote(slot, other, [0])]);
    await importTestBlock(4, head, [toVote(3, head, [0])]);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(blockWithNewerVote));
  });

  it("does not apply votes if attestations are skipped", async () => {
    const {forkChoice, importTestBlock, head, other} = await setup();

    await importTestBlock(4, other, [toVote(3, other, [0])], [], {importAttestations: AttestationImportOpt.Skip});
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(head));
  });

  it("rejects a gossip vote that is too old if a block vote had the same data", async () => {
    const {forkChoice, importTestBlock, head} = await setup();

    const vote = toVote((currentEpoch - 2) * SLOTS_PER_EPOCH, head, [0]);
    await importTestBlock(currentSlot - 1, head, [vote]);
    const attDataRoot = toRootHex(ssz.phase0.AttestationData.hashTreeRoot(vote.data));
    expect(() => forkChoice.onAttestation({...vote, attestingIndices: [1]}, attDataRoot)).toThrow(
      expect.objectContaining({
        type: expect.objectContaining({err: expect.objectContaining({code: InvalidAttestationCode.PAST_EPOCH})}),
      })
    );
  });

  it.each([1, 2])("tracks attesters in a recent block that voted for an unknown block %i epochs ago", async (n) => {
    const {trackAttesters, importTestBlock, head} = await setup();

    const unknownRoot = new Uint8Array(32).fill(2);
    await importTestBlock(currentSlot - 1, head, [toVote((currentEpoch - n) * SLOTS_PER_EPOCH, unknownRoot, [0])]);
    // seenAggregatedAttestations, seenBlockAttesters and the validator monitor
    expect(trackAttesters).toHaveBeenCalledTimes(3);
  });
});
