import {beforeEach, describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, computeEpochAtSlot} from "@lodestar/state-transition";
import {IndexedAttestation, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {
  ExecutionStatus,
  ForkChoice,
  ForkChoiceErrorCode,
  InvalidAttestationCode,
  PayloadStatus,
  ProtoArray,
} from "../../../src/index.js";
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

const genesisRoot = getBlockRoot(genesisSlot);

function toAttestation(
  slot: Slot,
  blockRoot: RootHex,
  attestingIndices: ValidatorIndex[],
  index = 0
): IndexedAttestation {
  const epoch = computeEpochAtSlot(slot);
  return {
    attestingIndices,
    data: {
      slot,
      index,
      beaconBlockRoot: fromHexString(blockRoot),
      source: {epoch: genesisEpoch, root: fromHexString(genesisRoot)},
      target: {epoch, root: fromHexString(epoch === genesisEpoch ? genesisRoot : blockRoot)},
    },
    signature: new Uint8Array(96),
  };
}

/** Genesis with two children at slots 1 and 2, the store's current slot is 3 */
function setup(): {
  forkChoice: ForkChoice;
  protoArray: ProtoArray;
  store: ReturnType<typeof makeStore>;
  root1: RootHex;
  root2: RootHex;
} {
  const protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, genesisRoot, false), genesisSlot);
  protoArray.onBlock(toProtoBlock(1, genesisRoot, false, {targetRoot: genesisRoot}), 1, null);
  protoArray.onBlock(toProtoBlock(2, genesisRoot, false, {targetRoot: genesisRoot}), 2, null);
  const store = makeStore();
  const forkChoice = new ForkChoice(config, store, protoArray, VALIDATOR_COUNT, null);
  return {forkChoice, protoArray, store, root1: getBlockRoot(1), root2: getBlockRoot(2)};
}

describe("Forkchoice / queued attestations", () => {
  it("does not throw on the next slot if the block of a queued attestation was pruned", () => {
    const {forkChoice, protoArray, store, root1, root2} = setup();

    // Finalizing the block at slot 2 prunes genesis and the competing block at slot 1 two slots later
    const checkpoint = {epoch: genesisEpoch, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.updateTime(5);

    // Attestations for the current slot are queued until the next slot
    forkChoice.onAttestation(toAttestation(5, root1, [0]), "0xatt1");
    forkChoice.onAttestation(toAttestation(5, root2, [1]), "0xatt2");

    forkChoice.setPruneThreshold(0);
    forkChoice.prune(root2);
    expect(forkChoice.hasBlockHexUnsafe(root1)).toBe(false);

    expect(() => forkChoice.updateTime(6)).not.toThrow();
    expect(forkChoice.updateHead().blockRoot).toBe(root2);
    expect(protoArray.nodes.find((node) => node.blockRoot === root2)?.weight).toBeGreaterThan(0);
  });

  it.each(["before", "after"])("removes the old vote's weight when pruning %s the queue drains", (pruneOrder) => {
    const {forkChoice, protoArray, store, root1, root2} = setup();
    forkChoice.onAttestation(toAttestation(2, root2, [0]), "0xold");
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBeGreaterThan(0n);

    const slot = 3 * SLOTS_PER_EPOCH;
    forkChoice.updateTime(slot - 2);
    const checkpoint = {epoch: 1, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.updateTime(slot);
    forkChoice.onAttestation(toAttestation(slot, root1, [0]), "0xqueued");

    if (pruneOrder === "before") forkChoice.prune(root2);
    forkChoice.updateTime(slot + 1);
    if (pruneOrder === "after") forkChoice.prune(root2);
    expect(forkChoice.hasBlockHexUnsafe(root1)).toBe(false);
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBe(0n);

    // The queued vote still supersedes a delayed vote from the previous epoch.
    forkChoice.onAttestation(toAttestation(slot - 1, root2, [0]), "0xdelayed");
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBe(0n);
  });

  it("does not throw on the next slot if an attestation with already validated data is queued after pruning", () => {
    const {forkChoice, store, root1, root2} = setup();

    const checkpoint = {epoch: genesisEpoch, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.updateTime(5);
    forkChoice.onAttestation(toAttestation(5, root1, [0]), "0xatt");

    forkChoice.setPruneThreshold(0);
    forkChoice.prune(root2);
    expect(forkChoice.hasBlockHexUnsafe(root1)).toBe(false);

    // Same attestation data as above, validation is skipped and the attestation is queued again
    forkChoice.onAttestation(toAttestation(5, root1, [1]), "0xatt");

    expect(() => forkChoice.updateTime(6)).not.toThrow();
  });

  it("counts eligible votes even when a later slot is first in the queue", () => {
    const {forkChoice, root1, root2} = setup();

    // Already applied vote for the block at slot 2
    forkChoice.onAttestation(toAttestation(2, root2, [0]), "0xpast");
    // Next slot attestation queued first, then the current slot attestations
    forkChoice.onAttestation(toAttestation(4, root2, [1]), "0xnext");
    forkChoice.onAttestation(toAttestation(3, root1, [2, 3, 4]), "0xcurrent");

    forkChoice.updateTime(4);
    expect(forkChoice.updateHead().blockRoot).toBe(root1);
  });

  it("applies the first of a validator's queued votes across blocks", () => {
    const {forkChoice, root1, root2} = setup();

    // The vote for root2 queues its block ahead of root1
    forkChoice.onAttestation(toAttestation(3, root2, [0]), "0xroot2");
    forkChoice.onAttestation(toAttestation(3, root1, [1, 2]), "0xroot1");
    forkChoice.onAttestation(toAttestation(3, root2, [1, 2]), "0xroot2");

    forkChoice.updateTime(4);
    expect(forkChoice.updateHead().blockRoot).toBe(root1);
  });

  it("does not apply the payload index limit to a pre-Electra committee index", () => {
    const {forkChoice, root1} = setup();
    expect(() => forkChoice.onAttestation(toAttestation(3, root1, [0], 2), "0xindex2")).not.toThrow();
  });

  describe("Gloas attestations to the last Fulu block", () => {
    const forkConfig = createChainForkConfig({...gloasConfig, GLOAS_FORK_EPOCH: 1});
    const slot = SLOTS_PER_EPOCH;
    const fuluBlock = toProtoBlock(slot - 1, genesisRoot, false, {targetRoot: genesisRoot});
    let protoArray: ProtoArray;
    let forkChoice: ForkChoice;

    beforeEach(() => {
      protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, "0x00", false), genesisSlot);
      protoArray.onBlock(fuluBlock, fuluBlock.slot, null);
      const store = makeStore();
      store.currentSlot = slot;
      forkChoice = new ForkChoice(forkConfig, store, protoArray, VALIDATOR_COUNT, null);
    });

    it.each([0, 1])("counts index %i for the FULL node", (index) => {
      forkChoice.onAttestation(toAttestation(slot, fuluBlock.blockRoot, [0], index), `0xindex${index}`);
      forkChoice.updateTime(slot + 1);
      forkChoice.updateHead();

      expect(protoArray.getNode(fuluBlock.blockRoot, PayloadStatus.FULL)?.weight).toBeGreaterThan(0n);
    });

    it("rejects index 2", () => {
      const attestation = toAttestation(slot, fuluBlock.blockRoot, [0], 2);
      expect(() => forkChoice.onAttestation(attestation, "0xindex2")).toThrow(
        expect.objectContaining({
          type: {
            code: ForkChoiceErrorCode.INVALID_ATTESTATION,
            err: {code: InvalidAttestationCode.INVALID_DATA_INDEX, index: 2},
          },
        })
      );
    });
  });

  it.each([
    {first: 0, second: 1, order: "EMPTY then FULL"},
    {first: 1, second: 0, order: "FULL then EMPTY"},
  ])("applies the first of a validator's queued payload votes for a Gloas block, $order", ({first, second}) => {
    const root1 = getBlockRoot(1);
    const protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, "0x00", false), genesisSlot);
    protoArray.onBlock(
      toProtoBlock(1, genesisRoot, true, {
        targetRoot: genesisRoot,
        executionPayloadBlockHash: getPayloadBlockHash(genesisSlot),
      }),
      1,
      null
    );
    const store = makeStore();
    store.currentSlot = 2;
    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
    forkChoice.onExecutionPayload(
      root1,
      getPayloadBlockHash(1),
      1,
      30_000_000,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );

    forkChoice.onAttestation(toAttestation(2, root1, [0], first), `0xindex${first}`);
    forkChoice.onAttestation(toAttestation(2, root1, [0], second), `0xindex${second}`);

    forkChoice.updateTime(3);
    forkChoice.updateHead();
    const statuses = [PayloadStatus.EMPTY, PayloadStatus.FULL];
    expect(protoArray.getNode(root1, statuses[first])?.weight).toBeGreaterThan(0n);
    expect(protoArray.getNode(root1, statuses[second])?.weight).toBe(0n);
  });

  function setupRetainedGloasFork(currentSlot: Slot): {
    forkChoice: ForkChoice;
    protoArray: ProtoArray;
    forkSlot: Slot;
    forkRoot: RootHex;
    canonicalSlot: Slot;
    canonicalRoot: RootHex;
  } {
    const preFinSlot = SLOTS_PER_EPOCH - 1;
    const finSlot = SLOTS_PER_EPOCH;
    const forkSlot = 2 * SLOTS_PER_EPOCH + 1;
    const canonicalSlot = 3 * SLOTS_PER_EPOCH;

    const preFinRoot = getBlockRoot(preFinSlot);
    const finRoot = getBlockRoot(finSlot);
    const forkRoot = getBlockRoot(forkSlot);
    const canonicalRoot = getBlockRoot(canonicalSlot);

    const genesisPayloadHash = getPayloadBlockHash(genesisSlot);
    const onGenesisPayload = {
      executionPayloadBlockHash: genesisPayloadHash,
      parentBlockHash: genesisPayloadHash,
    };

    const protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, "0x00", false), genesisSlot);
    protoArray.onBlock(
      toProtoBlock(preFinSlot, genesisRoot, false, {
        targetRoot: genesisRoot,
        executionPayloadBlockHash: genesisPayloadHash,
      }),
      preFinSlot,
      null
    );
    protoArray.onBlock(
      toProtoBlock(finSlot, preFinRoot, true, {...onGenesisPayload, targetRoot: finRoot}),
      finSlot,
      null
    );
    // Imported after finRoot without a FULL payload variant so prune(finRoot) retains it
    protoArray.onBlock(
      toProtoBlock(forkSlot, preFinRoot, true, {...onGenesisPayload, targetRoot: forkRoot}),
      forkSlot,
      null
    );
    protoArray.onBlock(
      toProtoBlock(canonicalSlot, finRoot, true, {
        ...onGenesisPayload,
        targetRoot: canonicalRoot,
        justifiedEpoch: 1,
        justifiedRoot: finRoot,
        finalizedEpoch: 1,
        finalizedRoot: finRoot,
        unrealizedJustifiedEpoch: 1,
        unrealizedJustifiedRoot: finRoot,
        unrealizedFinalizedEpoch: 1,
        unrealizedFinalizedRoot: finRoot,
      }),
      canonicalSlot,
      null
    );

    const store = makeStore();
    const finCheckpoint = {epoch: 1, root: fromHexString(finRoot), rootHex: finRoot};
    store.currentSlot = currentSlot;
    store.justified = {...store.justified, checkpoint: finCheckpoint};
    store.unrealizedJustified = {...store.unrealizedJustified, checkpoint: finCheckpoint};
    store.finalizedCheckpoint = finCheckpoint;
    store.unrealizedFinalizedCheckpoint = finCheckpoint;

    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
    forkChoice.updateHead();
    forkChoice.setPruneThreshold(0);
    forkChoice.prune(finRoot);

    expect(forkChoice.getBlockHexDefaultStatus(forkRoot)).toBeNull();
    expect(forkChoice.hasBlockHexUnsafe(forkRoot)).toBe(true);

    return {forkChoice, protoArray, forkSlot, forkRoot, canonicalSlot, canonicalRoot};
  }

  it("does not throw on the next slot for a queued attestation to a retained non-finalized-descendant Gloas block without FULL payload", () => {
    const canonicalSlot = 3 * SLOTS_PER_EPOCH;
    const {forkChoice, protoArray, forkRoot, canonicalRoot} = setupRetainedGloasFork(canonicalSlot);

    // Queue the vote for the retained fork block before canonical votes to ensure later entries are not dropped
    forkChoice.onAttestation(toAttestation(canonicalSlot, forkRoot, [0]), "0xfork");
    forkChoice.onAttestation(toAttestation(canonicalSlot, canonicalRoot, [1]), "0xcanon");

    expect(() => forkChoice.updateTime(canonicalSlot + 1)).not.toThrow();
    expect(forkChoice.updateHead().blockRoot).toBe(canonicalRoot);
    expect(protoArray.getNode(canonicalRoot, PayloadStatus.PENDING)?.weight).toBeGreaterThan(0n);
    expect(protoArray.getNode(forkRoot, PayloadStatus.EMPTY)?.weight).toBeGreaterThan(0n);
  });

  it("does not throw for a past-slot attestation to a retained non-finalized-descendant Gloas block without FULL payload", () => {
    const canonicalSlot = 3 * SLOTS_PER_EPOCH;
    const {forkChoice, protoArray, forkSlot, forkRoot} = setupRetainedGloasFork(canonicalSlot + 1);

    // slot > forkSlot votes for EMPTY; slot === forkSlot votes for PENDING
    expect(() => forkChoice.onAttestation(toAttestation(canonicalSlot, forkRoot, [0]), "0xfork-empty")).not.toThrow();
    expect(() => forkChoice.onAttestation(toAttestation(forkSlot, forkRoot, [1]), "0xfork-pending")).not.toThrow();

    forkChoice.updateHead();
    expect(protoArray.getNode(forkRoot, PayloadStatus.EMPTY)?.weight).toBeGreaterThan(0n);
    expect(protoArray.getNode(forkRoot, PayloadStatus.PENDING)?.weight).toBeGreaterThan(0n);
  });

  it("does not throw for a past-slot attestation with already validated data after pruning", () => {
    const {forkChoice, protoArray, store, root1, root2} = setup();
    forkChoice.onAttestation(toAttestation(2, root2, [0]), "0xold");
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBeGreaterThan(0n);

    const attSlot = 3 * SLOTS_PER_EPOCH;
    forkChoice.updateTime(attSlot - 1);
    const checkpoint = {epoch: 1, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.updateTime(attSlot + 1);
    forkChoice.onAttestation(toAttestation(attSlot, root1, [1]), "0xatt");

    forkChoice.setPruneThreshold(0);
    forkChoice.prune(root2);
    expect(forkChoice.hasBlockHexUnsafe(root1)).toBe(false);

    // Same attestation data in the same slot skips validateAttestationData and takes the direct slot < currentSlot path
    expect(() => forkChoice.onAttestation(toAttestation(attSlot, root1, [0]), "0xatt")).not.toThrow();
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBe(0n);
  });
});
