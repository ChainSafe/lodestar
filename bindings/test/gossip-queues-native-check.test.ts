import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {ExecutionStatus, ForkChoice} from "../src/fork-choice.js";
import {gossipQueues} from "../src/gossip-queues.js";
import {gossipValidation} from "../src/gossip-validation.js";
import bindings from "../src/index.js";
import {createStfState, stfConfig} from "./stfFixture.js";

const ELECTRA = 5;
/** Attestation groups of this size are released without waiting. */
const FULL_GROUP = 32;
const EPOCH = stfConfig.FULU_FORK_EPOCH + 1;
const SLOT = EPOCH * SLOTS_PER_EPOCH;
const unknownRoot = new Uint8Array(32).fill(9);

describe("native dependency checks", () => {
  let forkChoice: InstanceType<typeof ForkChoice>;
  let anchorRoot: Uint8Array;
  let id: number;

  beforeAll(() => {
    const config = new bindings.BeaconConfig(stfConfig, new Uint8Array(32));
    const state = bindings.BeaconStateView.createFromBytes(ssz.fulu.BeaconState.serialize(createStfState()), config);
    const cp = state.computeAnchorCheckpoint().checkpoint;
    anchorRoot = cp.root;
    forkChoice = new ForkChoice(
      config,
      0,
      {
        executionStatus: ExecutionStatus.PreMerge,
        finalizedCheckpoint: cp,
        justifiedCheckpoint: cp,
        parentRoot: new Uint8Array(32),
        proposerIndex: 0,
        root: cp.root,
        slot: state.slot,
        stateRoot: state.hashTreeRoot(),
        unrealizedFinalizedCheckpoint: cp,
        unrealizedJustifiedCheckpoint: cp,
        validatorCount: 16,
      },
      {
        justifiedBalances: () => new Uint16Array(16).fill(32),
        slotCommitteeMembers: () => new Uint32Array(0),
      }
    );
    gossipValidation.attach(forkChoice, -1);
    id = gossipQueues.create(1024, 64);
  });

  afterAll(() => {
    gossipQueues.close(id);
    gossipValidation.detach();
  });

  function offerVote(peer: string, receipt: string, root: Uint8Array, attester: number): void {
    const message = ssz.electra.SingleAttestation.serialize({
      attesterIndex: attester,
      committeeIndex: 0,
      data: {
        beaconBlockRoot: root,
        index: 0,
        slot: SLOT,
        source: {epoch: 0, root: new Uint8Array(32)},
        target: {epoch: EPOCH, root},
      },
      signature: new Uint8Array(96),
    });
    gossipQueues.offer(id, "beacon_attestation", ELECTRA, 0, peer, receipt, message, SLOT, SLOT, 0);
  }

  function drainJobs(): bigint[] {
    const {jobs} = gossipQueues.drain(id, true, new BigUint64Array(0), new Uint8Array(0), SLOT + 1, EPOCH - 1);
    return jobs.flat().map((delivery) => delivery.token);
  }

  it("leaves the checks to the host without an attached store", () => {
    gossipValidation.detach();
    try {
      expect(gossipQueues.checkNative(id, SLOT)).toBeNull();
    } finally {
      gossipValidation.attach(forkChoice, -1);
    }
  });

  it("releases votes for a known block and holds votes for an unknown one, to search", () => {
    for (let i = 0; i < FULL_GROUP; i++) offerVote("known", `k${i}`, anchorRoot, i);
    offerVote("unknown", "u", unknownRoot, 0);

    expect(gossipQueues.checkNative(id, SLOT)).toEqual([
      {block: true, kind: "beacon_attestation", payload: false, peerId: "unknown", root: unknownRoot, slot: SLOT},
    ]);
    const tokens = drainJobs();
    expect(tokens).toHaveLength(FULL_GROUP);
    for (const token of tokens) gossipQueues.complete(id, token);
    expect(gossipQueues.stats(id).topics.beacon_attestation.block.current).toBe(1);
  });
});
