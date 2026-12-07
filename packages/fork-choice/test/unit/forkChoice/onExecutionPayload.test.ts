import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {IndexedAttestation, RootHex, Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionStatus, ForkChoice, PayloadStatus, ProtoArray} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  VALIDATOR_COUNT,
  genesisEpoch,
  genesisSlot,
  getPayloadBlockHash,
  gloasConfig,
  makeStore,
  toProtoBlock,
} from "./proposerHeadTestUtils.js";

describe("ForkChoice onExecutionPayload head", () => {
  const jSlot = genesisSlot;
  const bSlot = genesisSlot + 1;
  const cSlot = genesisSlot + 2;
  const jRoot = getBlockRoot(jSlot);
  const bRoot = getBlockRoot(bSlot);
  const cRoot = getBlockRoot(cSlot);
  // B and C carry J's payload hash as parent hash, so B builds on J and C on B.EMPTY
  const onJPayload = {
    executionPayloadBlockHash: getPayloadBlockHash(jSlot),
    targetRoot: jRoot,
    parentBlockHash: getPayloadBlockHash(jSlot),
  };

  function build(currentSlot: Slot, withC: boolean): ForkChoice {
    const protoArray = ProtoArray.initialize(toProtoBlock(jSlot, "0x00", false), jSlot);
    protoArray.onBlock(toProtoBlock(bSlot, jRoot, true, onJPayload), currentSlot, null);
    if (withC) {
      protoArray.onBlock(toProtoBlock(cSlot, bRoot, true, onJPayload), currentSlot, null);
    }
    const store = makeStore();
    store.currentSlot = currentSlot;
    return new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
  }

  function vote(slot: Slot, root: RootHex, validators: number[]): IndexedAttestation {
    return {
      attestingIndices: validators,
      data: {
        slot,
        index: 0,
        beaconBlockRoot: fromHexString(root),
        source: {epoch: genesisEpoch, root: fromHexString(jRoot)},
        target: {epoch: genesisEpoch, root: fromHexString(jRoot)},
      },
      signature: new Uint8Array(96),
    };
  }

  function importPayloadB(forkChoice: ForkChoice): {root: RootHex; payloadStatus: PayloadStatus} {
    forkChoice.onExecutionPayload(
      bRoot,
      getPayloadBlockHash(bSlot),
      bSlot,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
    const head = forkChoice.getHead();
    const recomputed = forkChoice.updateHead();
    expect({root: head.blockRoot, payloadStatus: head.payloadStatus}).toEqual({
      root: recomputed.blockRoot,
      payloadStatus: recomputed.payloadStatus,
    });
    return {root: head.blockRoot, payloadStatus: head.payloadStatus};
  }

  it("moves the head to the FULL variant of a block in the current slot", () => {
    const forkChoice = build(bSlot, false);
    expect(forkChoice.updateHead().payloadStatus).toBe(PayloadStatus.EMPTY);

    expect(importPayloadB(forkChoice)).toEqual({root: bRoot, payloadStatus: PayloadStatus.FULL});
  });

  it("moves the head off a late child built on the EMPTY variant of its parent", () => {
    const forkChoice = build(cSlot, true);
    forkChoice.onAttestation(vote(bSlot, bRoot, [0, 1, 2]), "0xb");
    expect(forkChoice.updateHead().blockRoot).toBe(cRoot);

    expect(importPayloadB(forkChoice)).toEqual({root: bRoot, payloadStatus: PayloadStatus.FULL});
  });

  it("keeps a child built on the EMPTY variant of its parent with votes as head", () => {
    const forkChoice = build(cSlot + 1, true);
    forkChoice.onAttestation(vote(cSlot, cRoot, [0]), "0xc");
    expect(forkChoice.updateHead().blockRoot).toBe(cRoot);

    expect(importPayloadB(forkChoice)).toEqual({root: cRoot, payloadStatus: PayloadStatus.EMPTY});
  });

  it("applies votes queued in the previous slot before taking the head", () => {
    const forkChoice = build(cSlot, true);
    forkChoice.onAttestation(vote(cSlot, bRoot, [0, 1, 2]), "0xb");
    expect(forkChoice.updateHead().blockRoot).toBe(cRoot);
    forkChoice.updateTime(cSlot + 1);

    expect(importPayloadB(forkChoice)).toEqual({root: cRoot, payloadStatus: PayloadStatus.EMPTY});
  });

  it("recomputes the head when its branch lost viability at an epoch boundary", () => {
    const justifiedEpoch = 2;
    const lagRoot = getBlockRoot(3 * SLOTS_PER_EPOCH + 1);
    const viableRoot = getBlockRoot(3 * SLOTS_PER_EPOCH + 2);
    const protoArray = ProtoArray.initialize(toProtoBlock(jSlot, "0x00", false), jSlot);
    // the heavier branch has a voting source behind the store's justified checkpoint
    for (const [slot, epoch] of [
      [3 * SLOTS_PER_EPOCH + 1, justifiedEpoch - 1],
      [3 * SLOTS_PER_EPOCH + 2, justifiedEpoch],
    ]) {
      const checkpoints = {justifiedEpoch: epoch, unrealizedJustifiedEpoch: epoch, targetRoot: jRoot};
      protoArray.onBlock(toProtoBlock(slot, jRoot, true, {...onJPayload, ...checkpoints}), slot, null);
    }
    protoArray.applyScoreChanges({
      attestationDeltas: protoArray.nodes.map((node) =>
        node.payloadStatus !== PayloadStatus.PENDING ? 0 : node.blockRoot === lagRoot ? 2 : 1
      ),
      proposerBoost: null,
      justifiedEpoch,
      justifiedRoot: jRoot,
      finalizedEpoch: genesisEpoch,
      finalizedRoot: jRoot,
      currentSlot: 3 * SLOTS_PER_EPOCH + 3,
    });
    const store = makeStore();
    store.currentSlot = 3 * SLOTS_PER_EPOCH + 3;
    store.justified = {...store.justified, checkpoint: {...store.justified.checkpoint, epoch: justifiedEpoch}};
    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
    expect(forkChoice.getHead().blockRoot).toBe(lagRoot);
    forkChoice.updateTime(4 * SLOTS_PER_EPOCH);

    forkChoice.onExecutionPayload(
      lagRoot,
      getPayloadBlockHash(3 * SLOTS_PER_EPOCH + 1),
      3 * SLOTS_PER_EPOCH + 1,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );

    expect(forkChoice.getHead()).toMatchObject({blockRoot: viableRoot, payloadStatus: PayloadStatus.EMPTY});
  });

  it("never returns PENDING after same-slot onBlock and sibling onExecutionPayload", () => {
    const jExecHash = fromHexString(getBlockRoot(100));
    const jParentHash = fromHexString(getBlockRoot(99));
    const anchorBlock = ssz.gloas.BeaconBlock.defaultValue();
    anchorBlock.slot = jSlot;
    anchorBlock.body.signedExecutionPayloadBid.message.blockHash = jExecHash;
    anchorBlock.body.signedExecutionPayloadBid.message.parentBlockHash = jParentHash;
    const anchorRoot = ssz.gloas.BeaconBlock.hashTreeRoot(anchorBlock);
    const anchorRootHex = toRootHex(anchorRoot);

    const protoArray = new ProtoArray({
      pruneThreshold: 0,
      justifiedEpoch: genesisEpoch,
      justifiedRoot: anchorRootHex,
      finalizedEpoch: genesisEpoch,
      finalizedRoot: anchorRootHex,
    });
    protoArray.onBlock(
      toProtoBlock(jSlot, "0x00", true, {
        blockRoot: anchorRootHex,
        targetRoot: anchorRootHex,
        justifiedRoot: anchorRootHex,
        finalizedRoot: anchorRootHex,
        unrealizedJustifiedRoot: anchorRootHex,
        unrealizedFinalizedRoot: anchorRootHex,
        parentBlockHash: toRootHex(jParentHash),
        executionPayloadBlockHash: toRootHex(jParentHash),
      }),
      jSlot,
      null
    );
    const store = makeStore();
    const cp0 = {epoch: genesisEpoch, root: anchorRoot, rootHex: anchorRootHex};
    store.currentSlot = cSlot;
    store.justified = {...store.justified, checkpoint: cp0};
    store.unrealizedJustified = {...store.unrealizedJustified, checkpoint: cp0};
    store.finalizedCheckpoint = cp0;
    store.unrealizedFinalizedCheckpoint = cp0;
    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);

    const makeSibling = (proposerIndex: number, execHashSeed: number) => {
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.slot = bSlot;
      block.proposerIndex = proposerIndex;
      block.parentRoot = anchorRoot;
      block.body.signedExecutionPayloadBid.message.slot = bSlot;
      block.body.signedExecutionPayloadBid.message.blockHash = fromHexString(getBlockRoot(execHashSeed));
      block.body.signedExecutionPayloadBid.message.parentBlockHash = jParentHash;
      return {
        block,
        rootHex: toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(block)),
        execHashHex: getBlockRoot(execHashSeed),
      };
    };
    const siblingA = makeSibling(1, 201);
    const siblingB = makeSibling(2, 202);
    const [higher, lower] = siblingA.rootHex > siblingB.rootHex ? [siblingA, siblingB] : [siblingB, siblingA];

    const state = {
      slot: bSlot,
      currentJustifiedCheckpoint: cp0,
      finalizedCheckpoint: cp0,
      getBlockRootAtSlot: () => anchorRoot,
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: cp0, finalizedCheckpoint: cp0}),
    } as unknown as IBeaconStateView;

    forkChoice.onBlock(higher.block, state, 5000, 5000, cSlot, ExecutionStatus.Valid, DataAvailabilityStatus.Available);
    forkChoice.onBlock(lower.block, state, 5000, 5000, cSlot, ExecutionStatus.Valid, DataAvailabilityStatus.Available);
    forkChoice.onExecutionPayload(
      lower.rootHex,
      lower.execHashHex,
      bSlot,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );

    const head = forkChoice.getHead();
    expect(head.payloadStatus).not.toBe(PayloadStatus.PENDING);
    expect(() => forkChoice.shouldBuildOnFull(head, cSlot + 1)).not.toThrow();
    const recomputed = forkChoice.updateHead();
    expect({root: head.blockRoot, payloadStatus: head.payloadStatus}).toEqual({
      root: recomputed.blockRoot,
      payloadStatus: recomputed.payloadStatus,
    });
  });

  it("recomputes head when a same-slot onBlock advances justified checkpoint before onExecutionPayload", () => {
    const epoch3Slot = 3 * SLOTS_PER_EPOCH;
    const epoch4Slot = 4 * SLOTS_PER_EPOCH;
    const epoch6Slot = 6 * SLOTS_PER_EPOCH;
    const j3RootHex = getBlockRoot(epoch3Slot);
    const j4RootHex = getBlockRoot(epoch4Slot);
    const j3Hash = fromHexString(getBlockRoot(101));
    const j4Hash = fromHexString(getBlockRoot(102));
    const j3Cp = {epoch: 3, root: fromHexString(j3RootHex), rootHex: j3RootHex};
    const j4Cp = {epoch: 4, root: fromHexString(j4RootHex), rootHex: j4RootHex};

    const protoArray = new ProtoArray({
      pruneThreshold: 0,
      justifiedEpoch: 3,
      justifiedRoot: j3RootHex,
      finalizedEpoch: 3,
      finalizedRoot: j3RootHex,
    });
    protoArray.onBlock(
      toProtoBlock(epoch3Slot, "0x00", true, {
        blockRoot: j3RootHex,
        targetRoot: j3RootHex,
        justifiedEpoch: 3,
        justifiedRoot: j3RootHex,
        finalizedEpoch: 3,
        finalizedRoot: j3RootHex,
        unrealizedJustifiedEpoch: 3,
        unrealizedJustifiedRoot: j3RootHex,
        unrealizedFinalizedEpoch: 3,
        unrealizedFinalizedRoot: j3RootHex,
        parentBlockHash: toRootHex(j3Hash),
        executionPayloadBlockHash: toRootHex(j3Hash),
      }),
      epoch6Slot,
      null
    );
    protoArray.onBlock(
      toProtoBlock(epoch4Slot, j3RootHex, true, {
        blockRoot: j4RootHex,
        targetRoot: j4RootHex,
        justifiedEpoch: 3,
        justifiedRoot: j3RootHex,
        finalizedEpoch: 3,
        finalizedRoot: j3RootHex,
        unrealizedJustifiedEpoch: 3,
        unrealizedJustifiedRoot: j3RootHex,
        unrealizedFinalizedEpoch: 3,
        unrealizedFinalizedRoot: j3RootHex,
        parentBlockHash: toRootHex(j3Hash),
        executionPayloadBlockHash: toRootHex(j3Hash),
      }),
      epoch6Slot,
      null
    );

    const store = makeStore();
    store.currentSlot = epoch6Slot;
    store.justified = {...store.justified, checkpoint: j3Cp};
    store.unrealizedJustified = {...store.unrealizedJustified, checkpoint: j3Cp};
    store.finalizedCheckpoint = j3Cp;
    store.unrealizedFinalizedCheckpoint = j3Cp;
    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);

    // Import a same-slot block that advances the store's justified checkpoint to epoch 4 at j4RootHex
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = epoch6Slot;
    block.parentRoot = fromHexString(j4RootHex);
    block.body.signedExecutionPayloadBid.message.slot = epoch6Slot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = j3Hash;
    block.body.signedExecutionPayloadBid.message.blockHash = fromHexString(getBlockRoot(103));
    const state = {
      slot: epoch6Slot,
      currentJustifiedCheckpoint: j4Cp,
      finalizedCheckpoint: j3Cp,
      getBlockRootAtSlot: () => fromHexString(j4RootHex),
      computeUnrealizedCheckpoints: () => ({justifiedCheckpoint: j4Cp, finalizedCheckpoint: j3Cp}),
    } as unknown as IBeaconStateView;
    forkChoice.onBlock(block, state, 5000, 5000, epoch6Slot, ExecutionStatus.Valid, DataAvailabilityStatus.Available);

    // Deliver j4's payload in the same slot before updateHead(): j4's own voting source is 3 (non-viable at epoch 6 under j=4)
    forkChoice.onExecutionPayload(
      j4RootHex,
      toRootHex(j4Hash),
      epoch4Slot,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );

    const head = forkChoice.getHead();
    const recomputed = forkChoice.updateHead();
    expect({root: head.blockRoot, payloadStatus: head.payloadStatus}).toEqual({
      root: recomputed.blockRoot,
      payloadStatus: recomputed.payloadStatus,
    });
  });
});
