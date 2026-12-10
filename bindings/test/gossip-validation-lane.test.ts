import {ssz} from "@lodestar/types";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {type BlockSummary, ExecutionStatus, ForkChoice} from "../src/fork-choice.js";
import {gossipDependencyDecision, gossipQueues} from "../src/gossip-queues.js";
import {gossipValidation, nativeAttestationCode} from "../src/gossip-validation.js";
import bindings from "../src/index.js";
import {createStfState, stfConfig} from "./stfFixture.js";

const SINGLE_ATTESTATION_SIZE = 240;
const ELECTRA = 5;
/** Attestation groups of this size are released without waiting. */
const FULL_GROUP = 32;

function offerAttestations(id: number, count: number, subnet: number): void {
  for (let i = 0; i < count; i++) {
    const data = new Uint8Array(SINGLE_ATTESTATION_SIZE);
    data[8] = i;
    data[32] = 1;
    gossipQueues.offer(id, "beacon_attestation", ELECTRA, 0, "peer", String(i), data, 0, 0, subnet);
  }
}

const genesis = {epoch: 0, root: new Uint8Array(32).fill(1)};

function blockSummary(root: Uint8Array, parentRoot: Uint8Array, slot: number): BlockSummary {
  return {
    executionStatus: ExecutionStatus.PreMerge,
    finalizedCheckpoint: genesis,
    justifiedCheckpoint: genesis,
    parentRoot,
    proposerIndex: 0,
    root,
    slot,
    stateRoot: new Uint8Array(32),
    unrealizedFinalizedCheckpoint: genesis,
    unrealizedJustifiedCheckpoint: genesis,
    validatorCount: 16,
  };
}

function drainReady(id: number) {
  const checks = gossipQueues.checks(id, 0);
  return gossipQueues.drain(
    id,
    true,
    BigUint64Array.from(checks, (c) => c.token),
    new Uint8Array(checks.length).fill(gossipDependencyDecision.ready),
    0,
    0
  );
}

describe("native validation lane", () => {
  const config = new bindings.BeaconConfig(stfConfig, new Uint8Array(32));
  let state: InstanceType<typeof bindings.BeaconStateView>;
  let forkChoice: ForkChoice;
  let id: number;
  let completions = 0;
  let onComplete: (() => void) | null = null;

  beforeAll(() => {
    bindings.pubkeys.ensureCapacity(16);
    state = bindings.BeaconStateView.createFromBytes(ssz.fulu.BeaconState.serialize(createStfState()), config);
    forkChoice = new ForkChoice(config, 0, blockSummary(genesis.root, new Uint8Array(32), 0), {
      justifiedBalances: () => new Uint16Array(16).fill(32),
      slotCommitteeMembers: () => new Uint32Array(0),
    });
    id = gossipQueues.create(1024, 64);
    gossipQueues.configureNativeValidation(id, 2, () => {
      completions++;
      onComplete?.();
    });
  });

  afterAll(() => {
    gossipQueues.close(id);
    gossipValidation.detach();
  });

  it("leaves attestations to the host while no fork choice is attached", () => {
    gossipValidation.detach();
    offerAttestations(id, FULL_GROUP, 1);
    const {jobs} = drainReady(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toHaveLength(FULL_GROUP);
    for (const item of jobs[0]) expect(gossipQueues.complete(id, item.token)).toBe(true);
    expect(completions).toBe(0);
  });

  it("validates claimed batches on workers and hands back receipts, messages and results", async () => {
    gossipValidation.attach(forkChoice, -1);
    gossipValidation.cacheShufflings(state as Parameters<typeof gossipValidation.cacheShufflings>[0]);
    gossipValidation.advanceSeen(0);
    const completed = new Promise<void>((resolve) => {
      onComplete = resolve;
    });
    // No subnet marks a fork native validation does not serve: none of the batch is decided.
    offerAttestations(id, FULL_GROUP, -1);
    const {jobs} = drainReady(id);
    expect(jobs).toHaveLength(0);
    await completed;

    const {batches, misses} = gossipQueues.pollCompleted(id);
    expect(misses).toEqual([]);
    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch.messages.map((m) => String(m[8]))).toEqual(batch.receipts);
    expect(new Set(batch.receipts).size).toBe(FULL_GROUP);
    for (const group of batch.groups) expect(group?.[16]).toBe(1);
    expect(Array.from(batch.results.codes)).toEqual(Array(FULL_GROUP).fill(nativeAttestationCode.undecidable));
    expect(gossipQueues.stats(id).topics.beacon_attestation.executing).toBe(FULL_GROUP);
    for (const token of batch.tokens) expect(gossipQueues.complete(id, token)).toBe(true);
    expect(gossipQueues.stats(id).topics.beacon_attestation.executing).toBe(0);
    expect(gossipQueues.pollCompleted(id)).toEqual({batches: [], misses: []});
  });

  it("decides against the attached store as blocks arrive", async () => {
    gossipValidation.attach(forkChoice, -1);
    const voted = new Uint8Array(32).fill(2);
    const message = ssz.electra.SingleAttestation.serialize({
      attesterIndex: 0,
      committeeIndex: 0,
      data: {
        beaconBlockRoot: voted,
        index: 0,
        slot: 1,
        source: genesis,
        target: {epoch: 0, root: new Uint8Array(32).fill(9)},
      },
      signature: new Uint8Array(96),
    });
    const validate = async () =>
      (await gossipValidation.validateAttestations(message, Uint8Array.of(0), Uint8Array.of(0), ELECTRA, 10, 0))
        .codes[0];

    expect(await validate()).toBe(nativeAttestationCode.unknownBlock);
    forkChoice.onTick(60_000);
    forkChoice.onBlock(blockSummary(voted, genesis.root, 1));
    // The vote's target must be the voted block's checkpoint block for its epoch, the genesis block.
    expect(await validate()).toBe(nativeAttestationCode.invalidTargetRoot);
  });

  it("shares seen attesters with the host", () => {
    gossipValidation.advanceSeen(10);
    expect(gossipValidation.isSeen(10, 7)).toBe(false);
    gossipValidation.markSeen(10, 7);
    expect(gossipValidation.isSeen(10, 7)).toBe(true);
    expect(gossipValidation.isSeen(11, 7)).toBe(false);
    // Outside the tracked epochs nothing is recorded.
    gossipValidation.markSeen(20, 7);
    expect(gossipValidation.isSeen(20, 7)).toBe(false);
  });
});
