import {describe, expect, it} from "vitest";
import {gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionPayloadEnvelopeErrorCode} from "../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {validateGossipExecutionPayloadEnvelope} from "../../../../src/chain/validation/executionPayloadEnvelope.js";

describe("chain / validation / executionPayloadEnvelope omission claims root", () => {
  const claims: gloas.OmissionClaim[] = [{transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 1n}];

  async function validationErrorCode(
    envelopeClaims: gloas.OmissionClaim[],
    committedClaims: gloas.OmissionClaim[]
  ): Promise<string | undefined> {
    const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    const envelope = signedEnvelope.message;
    envelope.payload.slotNumber = 5;
    envelope.omissionClaims = envelopeClaims;
    const bid = ssz.heze.ExecutionPayloadBid.defaultValue();
    bid.omissionClaimsRoot = ssz.gloas.OmissionClaims.hashTreeRoot(committedClaims);
    bid.executionRequestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot(envelope.executionRequests);
    const chain = {
      config: {getForkName: () => "heze"},
      forkChoice: {
        getBlockDefaultStatus: () => ({slot: 5, parentRoot: toRootHex(envelope.parentBeaconBlockRoot)}),
        getBlockHex: () => null,
        getFinalizedCheckpoint: () => ({epoch: 0}),
      },
      seenPayloadEnvelopeInputCache: {
        get: () => ({
          hasPayloadEnvelope: () => false,
          getBuilderIndex: () => envelope.builderIndex,
          getBid: () => bid,
          getBlockHashHex: () => toRootHex(envelope.payload.blockHash),
        }),
      },
    } as unknown as IBeaconChain;
    try {
      await validateGossipExecutionPayloadEnvelope(chain, signedEnvelope);
      return undefined;
    } catch (e) {
      return (e as {type?: {code?: string}}).type?.code ?? String(e);
    }
  }

  it("rejects claims whose root does not match the bid", async () => {
    expect(await validationErrorCode(claims, [])).toBe(ExecutionPayloadEnvelopeErrorCode.OMISSION_CLAIMS_ROOT_MISMATCH);
  });

  it("passes the claims check when the root matches the bid", async () => {
    expect(await validationErrorCode(claims, claims)).not.toBe(
      ExecutionPayloadEnvelopeErrorCode.OMISSION_CLAIMS_ROOT_MISMATCH
    );
  });
});
