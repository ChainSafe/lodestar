import {describe, expect, it} from "vitest";
import {DataAvailabilityStatus, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {RootHex} from "@lodestar/types";
import {ExecutionStatus, PayloadStatus, ProtoArray, ProtoBlock} from "../../../src/index.js";
import {ProtoArrayErrorCode} from "../../../src/protoArray/errors.js";

const genesisRoot = "0x01";
const justifiedRoot = "0x10";
const parentRoot = "0x11";
const childRoots = ["0x12", "0x13"];
const startSlot = computeStartSlotAtEpoch(5);
const currentSlot = computeStartSlotAtEpoch(8);

function createBlock(slot: number, root: RootHex, parent: RootHex, votingSource: number, gloas: boolean): ProtoBlock {
  return {
    slot,
    blockRoot: root,
    parentRoot: parent,
    stateRoot: genesisRoot,
    targetRoot: genesisRoot,
    justifiedEpoch: votingSource,
    justifiedRoot: genesisRoot,
    finalizedEpoch: 0,
    finalizedRoot: genesisRoot,
    unrealizedJustifiedEpoch: votingSource,
    unrealizedJustifiedRoot: genesisRoot,
    unrealizedFinalizedEpoch: 0,
    unrealizedFinalizedRoot: genesisRoot,
    timeliness: true,
    importedTimely: true,
    ptcTimeliness: true,
    proposerIndex: 0,
    executionPayloadBlockHash: root,
    executionPayloadNumber: slot,
    executionPayloadGasLimit: 30000000,
    executionStatus: ExecutionStatus.Valid,
    dataAvailabilityStatus: DataAvailabilityStatus.Available,
    parentBlockHash: gloas ? parent : null,
    payloadStatus: PayloadStatus.FULL,
  };
}

function addPayload(protoArray: ProtoArray, root: RootHex, slot: number): void {
  protoArray.onExecutionPayload(
    root,
    slot,
    root,
    slot,
    30000000,
    null,
    ExecutionStatus.Valid,
    DataAvailabilityStatus.Available
  );
}

function setup(gloas: boolean): ProtoArray {
  const protoArray = new ProtoArray({
    pruneThreshold: 0,
    justifiedEpoch: 0,
    justifiedRoot: genesisRoot,
    finalizedEpoch: 0,
    finalizedRoot: genesisRoot,
  });
  for (const [slot, root, parent, source] of [
    [startSlot, justifiedRoot, genesisRoot, 3],
    [startSlot + 1, parentRoot, justifiedRoot, 4],
    [startSlot + 2, childRoots[0], parentRoot, 3],
    [startSlot + 3, childRoots[1], parentRoot, 3],
  ] as const) {
    protoArray.onBlock(createBlock(slot, root, parent, source, gloas), slot, null);
    if (gloas && slot <= startSlot + 1) addPayload(protoArray, root, slot);
  }
  return protoArray;
}

function update(protoArray: ProtoArray, gloas: boolean, slot: number, justifiedEpoch: number, deltas: number[]): void {
  const attestationDeltas = new Array<number>(protoArray.nodes.length).fill(0);
  for (const [i, root] of childRoots.entries()) {
    const index = protoArray.getNodeIndexByRootAndStatus(root, gloas ? PayloadStatus.EMPTY : PayloadStatus.FULL);
    if (index === undefined) throw Error(`Missing child ${root}`);
    attestationDeltas[index] = deltas[i];
  }
  protoArray.applyScoreChanges({
    attestationDeltas,
    proposerBoost: null,
    justifiedEpoch,
    justifiedRoot,
    finalizedEpoch: 0,
    finalizedRoot: genesisRoot,
    currentSlot: slot,
  });
}

describe.each([false, true])("best child selection (gloas=%s)", (gloas) => {
  for (const initiallyBest of [0, 1]) {
    for (const weights of [
      [10, 25],
      [25, 10],
      [10, 10],
    ]) {
      it(`retains the viable parent on the first update (initial=${initiallyBest}, weights=${weights})`, () => {
        const context = `gloas=${gloas}, initiallyBest=${initiallyBest}, weights=${weights}`;
        const protoArray = setup(gloas);
        const initialWeights = initiallyBest === 0 ? [10, 5] : [5, 10];
        update(protoArray, gloas, startSlot + 4, 3, initialWeights);
        expect(protoArray.findHead(justifiedRoot, startSlot + 4).blockRoot, `${context}: initial head`).toBe(
          childRoots[initiallyBest]
        );

        update(
          protoArray,
          gloas,
          currentSlot,
          4,
          weights.map((weight, i) => weight - initialWeights[i])
        );

        const parent = protoArray.getNode(parentRoot, PayloadStatus.FULL);
        expect(parent?.bestChild, `${context}: parent best child`).toBeUndefined();
        expect(parent?.bestDescendant, `${context}: parent best descendant`).toBeUndefined();
        const head = protoArray.findHead(justifiedRoot, currentSlot);
        expect(head.blockRoot, `${context}: viable head root`).toBe(parentRoot);
        expect(head.payloadStatus, `${context}: viable head payload status`).toBe(PayloadStatus.FULL);

        update(protoArray, gloas, currentSlot, 4, [0, 0]);
        expect(protoArray.findHead(justifiedRoot, currentSlot), `${context}: stable head after zero-delta update`).toBe(
          head
        );
      });
    }
  }
});

describe("Gloas best descendant invariants", () => {
  it("keeps the viable head when a non-viable child's payload arrives after the epoch update", () => {
    const protoArray = setup(true);
    update(protoArray, true, startSlot + 4, 3, [10, 5]);
    update(protoArray, true, currentSlot, 4, [0, 20]);
    addPayload(protoArray, childRoots[1], currentSlot);

    const head = protoArray.findHead(justifiedRoot, currentSlot);
    expect(head.blockRoot).toBe(parentRoot);
    expect(head.payloadStatus).toBe(PayloadStatus.FULL);
  });

  it("rejects an invalid best descendant instead of treating it as an empty filtered tree", () => {
    const protoArray = setup(true);
    update(protoArray, true, currentSlot, 4, [10, 25]);
    const justified = protoArray.getNode(justifiedRoot, PayloadStatus.PENDING);
    const invalidIndex = protoArray.getNodeIndexByRootAndStatus(childRoots[1], PayloadStatus.EMPTY);
    if (justified === undefined || invalidIndex === undefined) throw Error("Missing test nodes");
    // Deliberately break the invariant to exercise findHead's consistency check.
    justified.bestDescendant = invalidIndex;
    expect(() => protoArray.findHead(justifiedRoot, currentSlot)).toThrow(
      expect.objectContaining({
        type: expect.objectContaining({
          code: ProtoArrayErrorCode.INVALID_BEST_NODE,
          startRoot: justifiedRoot,
          headRoot: childRoots[1],
          headJustifiedEpoch: 3,
          headFinalizedEpoch: 0,
        }),
      })
    );
  });

  it("rejects a PENDING best descendant in findHead", () => {
    const protoArray = setup(true);
    update(protoArray, true, currentSlot, 4, [10, 25]);
    const justified = protoArray.getNode(justifiedRoot, PayloadStatus.PENDING);
    const pendingIndex = protoArray.getNodeIndexByRootAndStatus(parentRoot, PayloadStatus.PENDING);
    if (justified === undefined || pendingIndex === undefined) throw Error("Missing test nodes");
    justified.bestDescendant = pendingIndex;
    expect(() => protoArray.findHead(justifiedRoot, currentSlot)).toThrow(
      expect.objectContaining({
        type: expect.objectContaining({
          code: ProtoArrayErrorCode.INVALID_BEST_NODE,
          startRoot: justifiedRoot,
          headRoot: parentRoot,
          headJustifiedEpoch: 4,
          headFinalizedEpoch: 0,
        }),
      })
    );
  });

  it("links PENDING to EMPTY before attaching to parent so direct findHead never returns PENDING", () => {
    const protoArray = new ProtoArray({
      pruneThreshold: 0,
      justifiedEpoch: 0,
      justifiedRoot: genesisRoot,
      finalizedEpoch: 0,
      finalizedRoot: genesisRoot,
    });
    protoArray.onBlock(createBlock(0, genesisRoot, "0x00", 0, false), 0, null);
    protoArray.onBlock(createBlock(1, parentRoot, genesisRoot, 0, true), 1, null);

    const head = protoArray.findHead(genesisRoot, 1);
    expect(head.blockRoot).toBe(parentRoot);
    expect(head.payloadStatus).toBe(PayloadStatus.EMPTY);
  });

  it("rebuilds corrupted best-child links during applyScoreChanges", () => {
    const protoArray = setup(true);
    update(protoArray, true, startSlot + 4, 3, [10, 5]);
    const pendingParentIndex = protoArray.getNodeIndexByRootAndStatus(parentRoot, PayloadStatus.PENDING);
    const justified = protoArray.getNode(justifiedRoot, PayloadStatus.PENDING);
    if (justified === undefined || pendingParentIndex === undefined) throw Error("Missing test nodes");
    justified.bestChild = pendingParentIndex;
    justified.bestDescendant = pendingParentIndex;

    update(protoArray, true, currentSlot, 4, [0, 20]);
    const head = protoArray.findHead(justifiedRoot, currentSlot);
    expect(head.blockRoot).toBe(parentRoot);
    expect(head.payloadStatus).toBe(PayloadStatus.FULL);
  });
});
