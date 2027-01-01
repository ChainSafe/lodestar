import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {MAX_PENDING_DEPOSITS_PER_EPOCH_IZAR, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionStatus,
  ForkChoiceError,
  ForkChoiceErrorCode,
  IForkChoiceStore,
  InvalidAttestationCode,
  NativeForkChoice,
  PayloadStatus,
} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice attestations", () => {
  const genesisRoot = fromHexString(getBlockRoot(genesisSlot));
  const genesisCheckpoint = {epoch: 0, root: genesisRoot};
  const anchorPayload = new Uint8Array(32).fill(0x22);
  const anchorParentPayload = new Uint8Array(32).fill(0x33);

  function createForkChoice(store: IForkChoiceStore, config = gloasConfig): NativeForkChoice {
    return new NativeForkChoice(
      config,
      store,
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), true, {
          parentBlockHash: toRootHex(anchorParentPayload),
          executionPayloadBlockHash: toRootHex(anchorParentPayload),
          executionStatus: ExecutionStatus.Syncing,
          payloadStatus: PayloadStatus.PENDING,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: anchorPayload,
        bidParentBlockHash: anchorParentPayload,
      },
      null
    );
  }

  function state(validatorCount: number): IBeaconStateView {
    return {
      currentJustifiedCheckpoint: genesisCheckpoint,
      finalizedCheckpoint: genesisCheckpoint,
      computeUnrealizedCheckpoints: () => ({
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
      }),
      getBlockRootAtSlot: () => genesisRoot,
      validatorCount,
    } as unknown as IBeaconStateView;
  }

  it("allows one epoch of deposits past the largest registry it has seen", () => {
    const forkChoice = createForkChoice(makeStore());
    const block = ssz.gloas.BeaconBlock.defaultValue();
    block.slot = genesisSlot + 1;
    block.parentRoot = genesisRoot;
    block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
    block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(block.slot);
    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block);
    const attestation = (validatorIndex: number) => ({
      attestingIndices: [validatorIndex],
      data: {
        slot: block.slot,
        index: 0,
        beaconBlockRoot: blockRoot,
        source: genesisCheckpoint,
        target: genesisCheckpoint,
      },
      signature: new Uint8Array(96),
    });
    const limit = VALIDATOR_COUNT + MAX_PENDING_DEPOSITS_PER_EPOCH_IZAR;

    forkChoice.onBlock(
      block,
      state(VALIDATOR_COUNT),
      0,
      0,
      block.slot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    forkChoice.onAttestation(attestation(limit - 1), "", true);
    expect(() => forkChoice.onAttestation(attestation(limit), "", true)).toThrow("ValidatorIndexOutOfRange");

    const sibling = ssz.gloas.BeaconBlock.clone(block);
    sibling.proposerIndex = 1;
    forkChoice.onBlock(
      sibling,
      state(VALIDATOR_COUNT + 1),
      0,
      0,
      block.slot,
      ExecutionStatus.Syncing,
      DataAvailabilityStatus.Available
    );
    forkChoice.onAttestation(attestation(limit), "", true);
  });

  it("rejects a pre-izar target once izar started", () => {
    const izarConfig = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 1});
    const forkChoice = createForkChoice(makeStore(), izarConfig);
    forkChoice.updateTime(SLOTS_PER_EPOCH);
    const attestation = {
      attestingIndices: [0],
      data: {
        slot: SLOTS_PER_EPOCH - 1,
        index: 0,
        beaconBlockRoot: genesisRoot,
        source: genesisCheckpoint,
        target: genesisCheckpoint,
      },
      signature: new Uint8Array(96),
    };
    expect(() => forkChoice.onAttestation(attestation, "", true)).toThrow(
      new ForkChoiceError({
        code: ForkChoiceErrorCode.INVALID_ATTESTATION,
        err: {code: InvalidAttestationCode.PRE_IZAR_TARGET_EPOCH, targetEpoch: 0},
      })
    );
  });

  it("allows one epoch of deposits per epoch transition since finality", () => {
    const store = makeStore();
    const forkChoice = createForkChoice(store);
    forkChoice.updateTime(2 * SLOTS_PER_EPOCH);
    const limit = VALIDATOR_COUNT + 3 * MAX_PENDING_DEPOSITS_PER_EPOCH_IZAR;
    const slashing = (validatorIndex: number) => {
      const value = ssz.electra.AttesterSlashing.defaultValue();
      for (const [i, attestation] of [value.attestation1, value.attestation2].entries()) {
        attestation.attestingIndices = [validatorIndex];
        attestation.data.slot = 1n;
        attestation.data.beaconBlockRoot = new Uint8Array(32).fill(i + 1);
      }
      return value;
    };

    forkChoice.onAttesterSlashing(slashing(limit - 1));
    expect(store.equivocatingIndices.has(limit - 1)).toBe(true);
    expect(() => forkChoice.onAttesterSlashing(slashing(limit))).toThrow("ValidatorIndexOutOfRange");
  });

  it("applies a slashing with slots and epochs above 2^53", () => {
    const store = makeStore();
    const forkChoice = createForkChoice(store);
    const large = 2n ** 60n;
    const slashing = ssz.electra.AttesterSlashing.defaultValue();
    for (const [i, attestation] of [slashing.attestation1, slashing.attestation2].entries()) {
      attestation.attestingIndices = [0];
      attestation.data.slot = large;
      attestation.data.index = large;
      attestation.data.source.epoch = large + BigInt(i);
      attestation.data.target.epoch = large + 3n - BigInt(i);
    }

    forkChoice.onAttesterSlashing(slashing);
    expect(store.equivocatingIndices.has(0)).toBe(true);
  });

  it("moves the head to the block voted for in the previous slot when the next slot starts", () => {
    const store = makeStore();
    const slot = store.currentSlot;
    const forkChoice = createForkChoice(store);
    // Two late siblings, so neither gets the proposer boost and the head is a root tiebreak
    const roots = [0, 1].map((proposerIndex) => {
      const block = ssz.gloas.BeaconBlock.defaultValue();
      block.slot = slot;
      block.proposerIndex = proposerIndex;
      block.parentRoot = genesisRoot;
      block.body.signedExecutionPayloadBid.message.parentBlockHash = anchorParentPayload;
      block.body.signedExecutionPayloadBid.message.blockHash = new Uint8Array(32).fill(slot);
      forkChoice.onBlock(
        block,
        state(VALIDATOR_COUNT),
        gloasConfig.SLOT_DURATION_MS,
        0,
        slot,
        ExecutionStatus.Syncing,
        DataAvailabilityStatus.Available
      );
      return ssz.gloas.BeaconBlock.hashTreeRoot(block);
    });
    const head = forkChoice.updateHead().blockRoot;
    const other = roots.find((root) => toRootHex(root) !== head);
    if (other === undefined) throw Error("Head is not one of the siblings");

    // Votes from the current slot are queued until the next tick
    forkChoice.onAttestation(
      {
        attestingIndices: Array.from({length: VALIDATOR_COUNT}, (_, i) => i),
        data: {slot, index: 0, beaconBlockRoot: other, source: genesisCheckpoint, target: genesisCheckpoint},
        signature: new Uint8Array(96),
      },
      "",
      true
    );
    expect(forkChoice.getHead().blockRoot).toBe(head);

    forkChoice.updateTime(slot + 1);
    expect(forkChoice.getHead().blockRoot).toBe(toRootHex(other));
  });
});
