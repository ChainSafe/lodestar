import {describe, expect, it} from "vitest";
import {IForkChoice} from "@lodestar/fork-choice";
import {ForkName, ForkPostIzar, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {SingleAttestation, phase0, ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {IzarAttestationPool} from "../../../../src/chain/opPools/izarAttestationPool.js";

describe("chain / opPools / IzarAttestationPool", () => {
  // Epoch 1 in both presets: the shuffling check of getValidateAttestationDataFn() is skipped before epoch 2, so
  // only the source is checked
  const stateSlot = SLOTS_PER_EPOCH + 2;
  const attSlot = stateSlot - 1;
  const committee = Uint32Array.from([0, 1, 2, 3]);
  // Distinct, so that data targeting the current epoch must match the current justified checkpoint
  const justified: phase0.Checkpoint = {epoch: 0, root: new Uint8Array(32).fill(2)};
  const previousJustified: phase0.Checkpoint = {epoch: 0, root: new Uint8Array(32)};

  const state = {
    forkName: ForkName.izar,
    slot: stateSlot,
    epoch: 1,
    currentJustifiedCheckpoint: justified,
    previousJustifiedCheckpoint: previousJustified,
    getAttestingSet: () => ({core: committee, orbit: new Uint32Array(0)}),
    getShufflingAtEpoch: () => ({
      committeesPerSlot: 1,
      committees: Array.from({length: SLOTS_PER_EPOCH}, () => [committee]),
    }),
    getCurrentEpochParticipation: () => 0,
    getPreviousEpochParticipation: () => 0,
  } as unknown as IBeaconStateView;
  const forkChoice = {} as IForkChoice;

  function getData(source: phase0.Checkpoint): phase0.AttestationData {
    const data = ssz.phase0.AttestationData.defaultValue();
    data.slot = attSlot;
    data.target.epoch = 1;
    data.source = source;
    return data;
  }

  function add(pool: IzarAttestationPool, data: phase0.AttestationData, attesterIndex: number): void {
    const attestation: SingleAttestation<ForkPostIzar> = {
      committeeIndex: 0,
      attesterIndex,
      data,
      signature: new Uint8Array(8),
    } as SingleAttestation<ForkPostIzar>;
    pool.add(attestation, toHex(ssz.phase0.AttestationData.hashTreeRoot(data)));
  }

  it("packs data whose source is the state's justified checkpoint", () => {
    const pool = new IzarAttestationPool();
    add(pool, getData(justified), 0);
    add(pool, getData(justified), 1);

    const attestations = pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, state, []);
    expect(attestations).toHaveLength(1);
    expect(attestations[0].signature).toHaveLength(2);
  });

  it("skips data whose source is not the state's justified checkpoint", () => {
    const pool = new IzarAttestationPool();
    // the previous justified checkpoint, but the target is the current epoch
    const otherSource = previousJustified;
    // more attesters, so this data would be ranked first
    add(pool, getData(otherSource), 0);
    add(pool, getData(otherSource), 1);
    add(pool, getData(otherSource), 2);
    add(pool, getData(justified), 3);

    const attestations = pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, state, []);
    expect(attestations).toHaveLength(1);
    expect(ssz.phase0.Checkpoint.equals(attestations[0].data.source, justified)).toBe(true);
    expect(attestations[0].signature).toHaveLength(1);
  });

  it("skips votes that earn no flag", () => {
    const targetRoot = new Uint8Array(32).fill(3);
    const lateState = {
      ...state,
      slot: 2 * SLOTS_PER_EPOCH - 1,
      getBlockRootAtEpoch: () => targetRoot,
    } as unknown as IBeaconStateView;
    const getVote = (slot: number, root: Uint8Array): phase0.AttestationData => ({
      ...getData(justified),
      slot,
      target: {epoch: 1, root},
    });
    const lateVote = getVote(attSlot, targetRoot);
    const lateVoteWrongTarget = getVote(attSlot, new Uint8Array(32).fill(4));
    const timelyVoteWrongTarget = getVote(lateState.slot - 1, new Uint8Array(32).fill(4));

    const pool = new IzarAttestationPool();
    add(pool, lateVote, 0);
    add(pool, lateVoteWrongTarget, 1);
    add(pool, timelyVoteWrongTarget, 2);

    const attestations = pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, lateState, []);
    expect(attestations.map(({data}) => data)).toEqual([timelyVoteWrongTarget, lateVote]);
  });
});
