import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {ExecutionStatus, ForkChoice} from "../src/fork-choice.js";
import {gossipDependencyDecision, gossipQueues} from "../src/gossip-queues.js";
import {gossipValidation, nativeAttestationCode} from "../src/gossip-validation.js";
import bindings from "../src/index.js";
import {createStfState, stfConfig} from "./stfFixture.js";

const ELECTRA = 5;
/** Attestation groups of this size are released without waiting. */
const FULL_GROUP = 32;
const EPOCH = stfConfig.FULU_FORK_EPOCH + 2;
const SLOT = EPOCH * SLOTS_PER_EPOCH;

describe("native validation lane missing a shuffling", () => {
  let state: InstanceType<typeof bindings.BeaconStateView>;
  let anchorRoot: Uint8Array;
  let id: number;
  let onComplete: (() => void) | null = null;

  beforeAll(() => {
    bindings.pubkeys.ensureCapacity(16);
    const config = new bindings.BeaconConfig(stfConfig, new Uint8Array(32));
    state = bindings.BeaconStateView.createFromBytes(ssz.fulu.BeaconState.serialize(createStfState()), config);
    const cp = state.computeAnchorCheckpoint().checkpoint;
    anchorRoot = cp.root;
    const forkChoice = new ForkChoice(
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
    gossipValidation.advanceSeen(EPOCH);
    id = gossipQueues.create(1024, 64);
    gossipQueues.configureNativeValidation(id, 1, () => onComplete?.());
  });

  afterAll(() => {
    gossipQueues.close(id);
    gossipValidation.detach();
  });

  /**
   * Offers votes in the second epoch after the anchor's, for the anchor block: their shuffling is
   * the anchor state's two epochs ahead, which no kept state holds.
   */
  function offerVotes(): void {
    for (let i = 0; i < FULL_GROUP; i++) {
      const message = ssz.electra.SingleAttestation.serialize({
        attesterIndex: i,
        // The single committee per slot of 16 validators has index 0, so the shuffling decides this.
        committeeIndex: 1,
        data: {
          beaconBlockRoot: anchorRoot,
          index: 0,
          slot: SLOT,
          source: {epoch: 0, root: new Uint8Array(32)},
          target: {epoch: EPOCH, root: anchorRoot},
        },
        signature: new Uint8Array(96),
      });
      gossipQueues.offer(id, "beacon_attestation", ELECTRA, 0, "peer", String(i), message, SLOT, SLOT, 1);
    }
    const checks = gossipQueues.checks(id, SLOT);
    const {jobs} = gossipQueues.drain(
      id,
      true,
      BigUint64Array.from(checks, (c) => c.token),
      new Uint8Array(checks.length).fill(gossipDependencyDecision.ready),
      SLOT + 1,
      EPOCH - 1
    );
    expect(jobs).toHaveLength(0);
  }

  async function poll(): Promise<ReturnType<typeof gossipQueues.pollCompleted>> {
    await new Promise<void>((resolve) => {
      onComplete = resolve;
    });
    return gossipQueues.pollCompleted(id);
  }

  async function codesAfter(supply?: () => void): Promise<number[]> {
    offerVotes();
    const missed = await poll();
    expect(missed.batches).toHaveLength(0);
    expect(missed.misses).toHaveLength(1);
    const [miss] = missed.misses;
    expect(miss.epoch).toBe(EPOCH);
    expect(miss.blockRoot).toEqual(anchorRoot);

    supply?.();
    gossipQueues.resubmitNative(id, miss.poolSlot);
    expect(() => gossipQueues.resubmitNative(id, miss.poolSlot)).toThrow("NativeBatchNotParked");
    const {batches, misses} = await poll();
    expect(misses).toHaveLength(0);
    expect(batches).toHaveLength(1);
    for (const token of batches[0].tokens) gossipQueues.complete(id, token);
    return Array.from(new Set(batches[0].results.codes));
  }

  // Runs first: the next test caches the shuffling process-wide.
  it("ignores a batch whose shuffling the host could not supply", async () => {
    expect(await codesAfter()).toEqual([nativeAttestationCode.missingShuffling]);
  });

  it("validates a batch again once the host supplied the state holding its shuffling", async () => {
    const dialed = state.processSlots(SLOT - SLOTS_PER_EPOCH, {dontTransferCache: true});
    const decisionRoot = Buffer.from(dialed.getShufflingDecisionRoot(EPOCH).slice(2), "hex");
    expect(gossipValidation.hasShuffling(EPOCH, decisionRoot)).toBe(false);
    expect(
      await codesAfter(() =>
        gossipValidation.cacheShufflings(dialed as Parameters<typeof gossipValidation.cacheShufflings>[0])
      )
    ).toEqual([nativeAttestationCode.committeeIndexOutOfRange]);
    expect(gossipValidation.hasShuffling(EPOCH, decisionRoot)).toBe(true);
    expect(() => gossipValidation.hasShuffling(EPOCH, new Uint8Array(31))).toThrow("InvalidDecisionRoot");
  });
});
