import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {IndexedAttestation, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {ForkChoice, PayloadStatus, ProtoArray} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisEpoch, genesisSlot, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

const genesisRoot = getBlockRoot(genesisSlot);

function toAttestation(slot: Slot, blockRoot: RootHex, attestingIndices: ValidatorIndex[]): IndexedAttestation {
  const epoch = computeEpochAtSlot(slot);
  return {
    attestingIndices,
    data: {
      slot,
      index: 0,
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

    // Attestations for the current slot are queued until the next slot
    forkChoice.onAttestation(toAttestation(3, root1, [0]), "0xatt1");
    forkChoice.onAttestation(toAttestation(3, root2, [1]), "0xatt2");

    // Finalizing the block at slot 2 prunes genesis and the competing block at slot 1
    const checkpoint = {epoch: genesisEpoch, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.setPruneThreshold(0);
    forkChoice.prune(root2);
    expect(forkChoice.hasBlockHex(root1)).toBe(false);

    expect(() => forkChoice.updateTime(4)).not.toThrow();
    expect(forkChoice.updateHead().blockRoot).toBe(root2);
    expect(protoArray.nodes.find((node) => node.blockRoot === root2)?.weight).toBeGreaterThan(0);
  });

  it.each(["before", "after"])("removes the old vote's weight when pruning %s the queue drains", (pruneOrder) => {
    const {forkChoice, protoArray, store, root1, root2} = setup();
    forkChoice.onAttestation(toAttestation(2, root2, [0]), "0xold");
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBeGreaterThan(0n);

    const slot = 3 * SLOTS_PER_EPOCH;
    forkChoice.updateTime(slot);
    forkChoice.onAttestation(toAttestation(slot, root1, [0]), "0xqueued");

    const checkpoint = {epoch: 1, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    if (pruneOrder === "before") forkChoice.prune(root2);
    forkChoice.updateTime(slot + 1);
    if (pruneOrder === "after") forkChoice.prune(root2);
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBe(0n);

    // The queued vote still supersedes a delayed vote from the previous epoch.
    forkChoice.onAttestation(toAttestation(slot - 1, root2, [0]), "0xdelayed");
    forkChoice.updateHead();
    expect(protoArray.getNode(root2, PayloadStatus.FULL)?.weight).toBe(0n);
  });

  it("does not throw on the next slot if an attestation with already validated data is queued after pruning", () => {
    const {forkChoice, store, root1, root2} = setup();

    forkChoice.onAttestation(toAttestation(3, root1, [0]), "0xatt");

    const checkpoint = {epoch: genesisEpoch, root: fromHexString(root2), rootHex: root2};
    store.justified = {...store.justified, checkpoint};
    store.finalizedCheckpoint = checkpoint;
    forkChoice.setPruneThreshold(0);
    forkChoice.prune(root2);

    // Same attestation data as above, validation is skipped and the attestation is queued again
    forkChoice.onAttestation(toAttestation(3, root1, [1]), "0xatt");

    expect(() => forkChoice.updateTime(4)).not.toThrow();
  });

  it("applies attestations of a past slot queued after attestations of a later slot", () => {
    const {forkChoice, root1, root2} = setup();

    // Already applied vote for the block at slot 2
    forkChoice.onAttestation(toAttestation(2, root2, [0]), "0xpast");
    // Next slot attestation queued first, then the current slot attestations
    forkChoice.onAttestation(toAttestation(4, root2, [1]), "0xnext");
    forkChoice.onAttestation(toAttestation(3, root1, [2, 3, 4]), "0xcurrent");

    forkChoice.updateTime(4);
    expect(forkChoice.updateHead().blockRoot).toBe(root1);
  });
});
