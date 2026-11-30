import {describe, expect, it} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import type {IBeaconStateViewGloas} from "@lodestar/state-transition";
import {gloas, ssz} from "@lodestar/types";
import {verifyExecutionPayloadEnvelope} from "../../../../src/chain/blocks/verifyExecutionPayloadEnvelope.js";

describe("chain / blocks / verifyExecutionPayloadEnvelope omission claims root", () => {
  const config = createBeaconConfig(
    createChainForkConfig({
      ...configDef,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
    }),
    new Uint8Array(32)
  );
  const claims: gloas.OmissionClaim[] = [
    {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 0n},
    {transactionHash: new Uint8Array(32).fill(0x22), evaluationIndex: 3n},
  ];

  function verify(envelopeClaims: gloas.OmissionClaim[], committedClaims: gloas.OmissionClaim[]): void {
    const stateRoot = new Uint8Array(32).fill(0x55);
    const latestBlockHeader = ssz.phase0.BeaconBlockHeader.defaultValue();
    const bid = ssz.heze.ExecutionPayloadBid.defaultValue();
    bid.omissionClaimsRoot = ssz.gloas.OmissionClaims.hashTreeRoot(committedClaims);
    const state = {
      latestBlockHeader,
      hashTreeRoot: () => stateRoot,
      latestExecutionPayloadBid: bid,
      latestBlockHash: new Uint8Array(32),
      genesisTime: 0,
      payloadExpectedWithdrawals: [],
    } as unknown as IBeaconStateViewGloas;
    const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
    envelope.beaconBlockRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot({...latestBlockHeader, stateRoot});
    envelope.omissionClaims = envelopeClaims;
    bid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(envelope.executionRequests);
    verifyExecutionPayloadEnvelope(config, state, envelope);
  }

  it("accepts claims matching the bid root", () => {
    expect(() => verify(claims, claims)).not.toThrow();
  });

  it("accepts no claims when the bid commits to an empty list", () => {
    expect(() => verify([], [])).not.toThrow();
  });

  it("rejects claims the bid did not commit to", () => {
    expect(() => verify(claims, [])).toThrow(/Omission claims root mismatch/);
  });

  it("rejects reordered claims", () => {
    expect(() => verify([...claims].reverse(), claims)).toThrow(/Omission claims root mismatch/);
  });

  it("rejects a dropped claim", () => {
    expect(() => verify([claims[0]], claims)).toThrow(/Omission claims root mismatch/);
  });
});
