import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateViewGloas} from "@lodestar/state-transition";
import {heze, ssz} from "@lodestar/types";
import {verifyExecutionPayloadEnvelope} from "../../../../src/chain/blocks/verifyExecutionPayloadEnvelope.js";

describe("verifyExecutionPayloadEnvelope omission claims", () => {
  const config = createBeaconConfig(
    {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
    },
    new Uint8Array(32)
  );
  const slot = SLOTS_PER_EPOCH + 1;
  const claims: heze.OmissionClaims = [
    {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 0n},
    // A repeated hash and an index past any payload are for the execution layer to interpret
    {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 2n ** 64n - 1n},
  ];

  /** A state view and an envelope that agree on everything, so only the claims root decides the outcome */
  function setup(committedClaims: heze.OmissionClaims): {
    state: IBeaconStateViewGloas;
    envelope: heze.ExecutionPayloadEnvelope;
  } {
    const stateRoot = new Uint8Array(32).fill(0x01);
    const latestBlockHeader = {
      ...ssz.phase0.BeaconBlockHeader.defaultValue(),
      slot,
      parentRoot: new Uint8Array(32).fill(0x02),
    };
    const blockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot({...latestBlockHeader, stateRoot});

    const envelope = ssz.heze.ExecutionPayloadEnvelope.defaultValue();
    envelope.beaconBlockRoot = blockRoot;
    envelope.parentBeaconBlockRoot = latestBlockHeader.parentRoot;
    envelope.payload.slotNumber = slot;
    envelope.payload.timestamp = slot * (config.SLOT_DURATION_MS / 1000);
    envelope.payload.blockHash = new Uint8Array(32).fill(0x03);
    envelope.omissionClaims = claims;

    const bid = ssz.heze.ExecutionPayloadBid.defaultValue();
    bid.builderIndex = envelope.builderIndex;
    bid.blockHash = envelope.payload.blockHash;
    bid.executionRequestsRoot = ssz.heze.ExecutionRequests.hashTreeRoot(envelope.executionRequests);
    bid.omissionClaimsRoot = ssz.heze.OmissionClaims.hashTreeRoot(committedClaims);

    const state = {
      forkName: ForkName.heze,
      genesisTime: 0,
      latestBlockHeader,
      hashTreeRoot: () => stateRoot,
      latestExecutionPayloadBid: bid,
      latestBlockHash: envelope.payload.parentHash,
      payloadExpectedWithdrawals: [],
    } as unknown as IBeaconStateViewGloas;
    return {state, envelope};
  }

  it("accepts the claims the bid committed to, unchanged", () => {
    const {state, envelope} = setup(claims);
    expect(() => verifyExecutionPayloadEnvelope(config, state, envelope)).not.toThrow();
  });

  const alteredClaims: {name: string; committed: heze.OmissionClaims}[] = [
    {name: "an empty list", committed: []},
    {name: "the claims in another order", committed: [claims[1], claims[0]]},
    {name: "one claim less", committed: [claims[0]]},
  ];
  for (const {name, committed} of alteredClaims) {
    it(`rejects an envelope when the bid committed to ${name}`, () => {
      const {state, envelope} = setup(committed);
      expect(() => verifyExecutionPayloadEnvelope(config, state, envelope)).toThrow("Omission claims root mismatch");
    });
  }

  it("still verifies the claims root when the execution requests root check is skipped", () => {
    const {state, envelope} = setup([]);
    expect(() => verifyExecutionPayloadEnvelope(config, state, envelope, {verifyExecutionRequestsRoot: false})).toThrow(
      "Omission claims root mismatch"
    );
  });

  it("does not apply the claims check to a gloas block whose state was advanced past the heze fork", () => {
    const boundaryConfig = createBeaconConfig(
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: 2,
      },
      new Uint8Array(32)
    );
    // Last gloas slot, the slots after it were skipped and the state was upgraded to heze
    const gloasSlot = 2 * SLOTS_PER_EPOCH - 1;
    const stateRoot = new Uint8Array(32).fill(0x01);
    const latestBlockHeader = {...ssz.phase0.BeaconBlockHeader.defaultValue(), slot: gloasSlot};

    const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
    envelope.beaconBlockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot({...latestBlockHeader, stateRoot});
    envelope.payload.slotNumber = gloasSlot;
    envelope.payload.timestamp = gloasSlot * (boundaryConfig.SLOT_DURATION_MS / 1000);

    const bid = ssz.heze.ExecutionPayloadBid.defaultValue();
    bid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(envelope.executionRequests);
    bid.omissionClaimsRoot = ssz.heze.OmissionClaims.hashTreeRoot([]);

    const state = {
      forkName: ForkName.heze,
      genesisTime: 0,
      latestBlockHeader,
      hashTreeRoot: () => stateRoot,
      latestExecutionPayloadBid: bid,
      latestBlockHash: envelope.payload.parentHash,
      payloadExpectedWithdrawals: [],
    } as unknown as IBeaconStateViewGloas;

    expect(() => verifyExecutionPayloadEnvelope(boundaryConfig, state, envelope)).not.toThrow();
  });
});
