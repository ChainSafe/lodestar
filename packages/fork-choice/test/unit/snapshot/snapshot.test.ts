import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {IndexedAttestation, RootHex, Slot} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoice,
  ForkChoiceSnapshotError,
  ForkChoiceSnapshotErrorCode,
  ForkChoiceStore,
  LVHInvalidJudged,
  PayloadStatus,
  ProtoArray,
  decodeForkChoiceSnapshot,
  encodeForkChoiceSnapshot,
} from "../../../src/index.js";
import {NULL_VOTE_INDEX} from "../../../src/protoArray/interface.js";
import {getBlockRoot} from "../../utils/index.js";
import {
  BALANCE_INCREMENT,
  VALIDATOR_COUNT,
  genesisEpoch,
  gloasConfig,
  makeStore,
  toProtoBlock,
} from "../forkChoice/proposerHeadTestUtils.js";

describe("fork choice snapshot", () => {
  const payloadHash = (slot: Slot): RootHex => toHex(Buffer.alloc(32, 0xe0 + slot));
  const jRoot = getBlockRoot(0);
  const bRoot = getBlockRoot(1);
  const cRoot = getBlockRoot(2);
  const dRoot = getBlockRoot(3);
  const currentSlot = 5;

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

  /**
   * J (pre-Gloas anchor) <- B (Gloas, with payload) <- C on B.FULL
   *                                                 <- D on B.EMPTY
   */
  function build(): ForkChoice {
    const protoArray = ProtoArray.initialize(
      toProtoBlock(0, toHex(Buffer.alloc(32)), false, {executionPayloadBlockHash: payloadHash(0)}),
      0
    );
    const onParent = (slot: Slot, parentRoot: RootHex, parentHash: RootHex) =>
      toProtoBlock(slot, parentRoot, true, {
        parentBlockHash: parentHash,
        executionPayloadBlockHash: parentHash,
        targetRoot: jRoot,
        executionStatus: ExecutionStatus.Syncing,
      });
    protoArray.onBlock(onParent(1, jRoot, payloadHash(0)), currentSlot, null);
    protoArray.onExecutionPayload(
      bRoot,
      currentSlot,
      payloadHash(1),
      1,
      30_000_000,
      null,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
    protoArray.onBlock(onParent(2, bRoot, payloadHash(1)), currentSlot, null);
    protoArray.onBlock(onParent(3, bRoot, payloadHash(0)), currentSlot, null);

    const store = makeStore();
    store.currentSlot = currentSlot;
    store.equivocatingIndices.add(VALIDATOR_COUNT - 1);
    const forkChoice = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
    forkChoice.onAttestation(vote(2, cRoot, [0, 1, 2, 3]), "0xc");
    forkChoice.onAttestation(vote(3, dRoot, [4, 5, 6, 7, 8, VALIDATOR_COUNT - 1]), "0xd");
    forkChoice.notifyPtcMessages(bRoot, 1, [0], true, true);
    forkChoice.updateHead();
    return forkChoice;
  }

  function restore(bytes: Uint8Array): ForkChoice {
    const snapshot = decodeForkChoiceSnapshot(bytes);
    const store = ForkChoiceStore.fromSnapshot(
      snapshot,
      () => snapshot.justified.balances,
      () => null
    );
    return ForkChoice.fromSnapshot(gloasConfig, store, snapshot, null);
  }

  it("restores the same head, weights, checkpoints and PTC votes", () => {
    const original = build();
    const restored = restore(encodeForkChoiceSnapshot(original.captureSnapshot()));

    const head = original.getHead();
    expect({root: head.blockRoot, payloadStatus: head.payloadStatus}).toEqual({
      root: dRoot,
      payloadStatus: PayloadStatus.EMPTY,
    });
    expect(restored.getHead()).toEqual({...head, executionStatus: ExecutionStatus.Syncing});
    expect(restored.getAllNodes()).toEqual(
      original.getAllNodes().map((node) => ({...node, executionStatus: ExecutionStatus.Syncing}))
    );
    expect(restored.getTime()).toBe(currentSlot);
    expect(restored.getJustifiedCheckpoint()).toEqual(original.getJustifiedCheckpoint());
    expect(restored.getFinalizedCheckpoint()).toEqual(original.getFinalizedCheckpoint());
    expect(restored.getPTCVotes(bRoot)).toEqual(original.getPTCVotes(bRoot));
    // D holds 5 votes, the equivocating validator's vote is left out
    const dWeight = restored.getAllNodes().find((n) => n.blockRoot === dRoot && n.payloadStatus === 0)?.weight;
    expect(dWeight).toBe(BigInt(5 * BALANCE_INCREMENT) * 1_000_000_000n);
  });

  it("leaves out invalid blocks and lets the execution engine judge the others again", () => {
    const protoArray = ProtoArray.initialize(
      toProtoBlock(0, toHex(Buffer.alloc(32)), false, {executionPayloadBlockHash: payloadHash(0)}),
      0
    );
    const addBlock = (
      slot: Slot,
      parentRoot: RootHex,
      executionStatus: ExecutionStatus.Valid | ExecutionStatus.Syncing
    ) =>
      protoArray.onBlock(
        toProtoBlock(slot, parentRoot, false, {
          executionPayloadBlockHash: payloadHash(slot),
          targetRoot: jRoot,
          executionStatus,
        }),
        currentSlot,
        null
      );
    // J <- B <- C
    //        <- D, which has the most votes
    addBlock(1, jRoot, ExecutionStatus.Valid);
    addBlock(2, bRoot, ExecutionStatus.Valid);
    addBlock(3, bRoot, ExecutionStatus.Syncing);
    const store = makeStore();
    store.currentSlot = currentSlot;
    const original = new ForkChoice(gloasConfig, store, protoArray, VALIDATOR_COUNT, null);
    original.onAttestation(vote(2, cRoot, [0, 1]), "0xc");
    original.onAttestation(vote(3, dRoot, [2, 3, 4]), "0xd");
    expect(
      original.validateLatestHash({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: payloadHash(1),
        invalidateFromBlockRoot: dRoot,
        invalidateFromBlockHash: payloadHash(3),
        judged: LVHInvalidJudged.FromBlock,
      })
    ).toEqual({applied: true});
    original.updateHead();
    expect(original.getHead().blockRoot).toBe(cRoot);

    const restored = restore(encodeForkChoiceSnapshot(original.captureSnapshot()));

    const head = restored.getHead();
    expect([head.blockRoot, head.executionStatus]).toEqual([cRoot, ExecutionStatus.Syncing]);
    expect(restored.hasBlockHexUnsafe(dRoot)).toBe(false);

    // C was Valid before, an engine that no longer agrees can invalidate it
    expect(
      restored.validateLatestHash({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: payloadHash(1),
        invalidateFromBlockRoot: cRoot,
        invalidateFromBlockHash: payloadHash(2),
        judged: LVHInvalidJudged.FromBlock,
      })
    ).toEqual({applied: true});
  });

  it("leaves out an invalid Gloas payload and its descendants, but not its block", () => {
    // Restored once, so that B's payload is Syncing and can be invalidated
    const original = restore(encodeForkChoiceSnapshot(build().captureSnapshot()));
    expect(
      original.validateLatestHash({
        executionStatus: ExecutionStatus.Invalid,
        latestValidExecHash: payloadHash(0),
        invalidateFromBlockRoot: bRoot,
        invalidateFromBlockHash: payloadHash(1),
        judged: LVHInvalidJudged.FromBlock,
      })
    ).toEqual({applied: true});

    const snapshot = original.captureSnapshot();
    const restored = restore(encodeForkChoiceSnapshot(snapshot));

    expect(restored.getAllNodes().map((n) => [n.blockRoot, n.payloadStatus, n.parent])).toEqual([
      [jRoot, PayloadStatus.FULL, undefined],
      [bRoot, PayloadStatus.PENDING, 0],
      [bRoot, PayloadStatus.EMPTY, 1],
      [dRoot, PayloadStatus.PENDING, 2],
      [dRoot, PayloadStatus.EMPTY, 3],
    ]);
    expect(restored.getHead().blockRoot).toBe(dRoot);
    // The votes for C are gone, the ones for D moved with its node
    expect(Array.from(snapshot.voteNextIndices.subarray(0, 9))).toEqual([
      ...Array(4).fill(NULL_VOTE_INDEX),
      ...Array(5).fill(3),
    ]);
    expect(Array.from(snapshot.voteNextSlots.subarray(0, 9))).toEqual([...Array(4).fill(0), ...Array(5).fill(3)]);
    expect(restored.getPTCVotes(bRoot)).toEqual(original.getPTCVotes(bRoot));
  });

  it("validates the restored head and its ancestors with one verdict", () => {
    const restored = restore(encodeForkChoiceSnapshot(build().captureSnapshot()));

    expect(
      restored.validateLatestHash({
        executionStatus: ExecutionStatus.Valid,
        latestValidExecHash: payloadHash(1),
        blockRoot: cRoot,
      })
    ).toEqual({applied: true});

    // D is on another branch, but its EMPTY parent carries the payload of J
    expect(restored.getAllNodes().map((node) => node.executionStatus)).toEqual(Array(8).fill(ExecutionStatus.Valid));
  });

  it("is not affected by updates after the capture", () => {
    const forkChoice = build();
    const snapshot = forkChoice.captureSnapshot();
    const bytes = encodeForkChoiceSnapshot(snapshot);
    forkChoice.onAttestation(vote(4, cRoot, [4, 5, 6, 7, 8, 9, 10]), "0xc2");
    forkChoice.notifyPtcMessages(bRoot, 1, [1], false, false);
    forkChoice.updateTime(currentSlot + 1);

    expect(encodeForkChoiceSnapshot(snapshot)).toEqual(bytes);
  });

  it("encodes votes with 32 bit ids once there are more than 65535 distinct votes", () => {
    const snapshot = build().captureSnapshot();
    const validatorCount = 70_000;
    snapshot.voteNextIndices = new Uint32Array(validatorCount).fill(1);
    snapshot.voteNextSlots = Uint32Array.from({length: validatorCount}, (_, i) => i);
    // a NULL vote keeps its slot, live fork choice compares newer votes against it
    snapshot.voteNextIndices[0] = NULL_VOTE_INDEX;
    snapshot.voteNextSlots[0] = 77;

    const decoded = decodeForkChoiceSnapshot(encodeForkChoiceSnapshot(snapshot));
    expect(decoded.voteNextIndices).toEqual(snapshot.voteNextIndices);
    expect(decoded.voteNextSlots).toEqual(snapshot.voteNextSlots);
  });

  it("rejects truncated bytes, trailing bytes and unknown versions", () => {
    const bytes = encodeForkChoiceSnapshot(build().captureSnapshot());
    const expectCode = (input: Uint8Array, code: ForkChoiceSnapshotErrorCode): void => {
      try {
        decodeForkChoiceSnapshot(input);
        expect.fail("expected decode to throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ForkChoiceSnapshotError);
        expect((e as ForkChoiceSnapshotError).type.code).toBe(code);
      }
    };

    expectCode(bytes.subarray(0, bytes.length - 1), ForkChoiceSnapshotErrorCode.MALFORMED);
    expectCode(Uint8Array.from([...bytes, 0]), ForkChoiceSnapshotErrorCode.MALFORMED);
    const otherVersion = bytes.slice();
    otherVersion[0] += 1;
    expectCode(otherVersion, ForkChoiceSnapshotErrorCode.UNSUPPORTED_VERSION);
  });

  it("restores a pruned tree that keeps a late payload variant of a pruned block", () => {
    const protoArray = ProtoArray.initialize(
      toProtoBlock(0, toHex(Buffer.alloc(32)), false, {executionPayloadBlockHash: payloadHash(0)}),
      0
    );
    const gloasBlock = (slot: Slot, parentRoot: RootHex) =>
      toProtoBlock(slot, parentRoot, true, {
        parentBlockHash: payloadHash(0),
        executionPayloadBlockHash: payloadHash(0),
      });
    protoArray.onBlock(gloasBlock(1, jRoot), currentSlot, null);
    protoArray.onBlock(gloasBlock(2, bRoot), currentSlot, null);
    // B's payload arrives after C, so its FULL node survives pruning at C while B's PENDING and EMPTY do not
    protoArray.onExecutionPayload(
      bRoot,
      currentSlot,
      payloadHash(1),
      1,
      30_000_000,
      null,
      ExecutionStatus.Valid,
      DataAvailabilityStatus.Available
    );
    protoArray.maybePrune(cRoot);
    expect(protoArray.nodes.map((n) => [n.blockRoot, n.payloadStatus])).toEqual([
      [cRoot, PayloadStatus.PENDING],
      [cRoot, PayloadStatus.EMPTY],
      [bRoot, PayloadStatus.FULL],
    ]);
    const checkpoints = {justifiedEpoch: 0, justifiedRoot: cRoot, finalizedEpoch: 0, finalizedRoot: cRoot};

    const restored = ProtoArray.fromSnapshot(protoArray.toSnapshot(), checkpoints);

    expect(restored.nodes.map((n) => [n.blockRoot, n.payloadStatus, n.parent])).toEqual(
      protoArray.nodes.map((n) => [n.blockRoot, n.payloadStatus, n.parent])
    );
    expect([...restored.indices]).toEqual([...protoArray.indices]);
  });

  it("rejects a node whose parent is not an earlier node of its parent block", () => {
    const snapshot = build().captureSnapshot();
    const last = snapshot.nodes.length - 1;
    snapshot.nodes[last] = {...snapshot.nodes[last], parent: 0};

    expect(() => restore(encodeForkChoiceSnapshot(snapshot))).toThrow(ForkChoiceSnapshotError);
  });
});
