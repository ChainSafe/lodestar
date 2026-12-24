import {describe, expect, it} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {IndexedAttestation, Slot} from "@lodestar/types";
import {ForkChoice, ForkChoiceErrorCode, InvalidAttestationCode, ProtoArray} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {VALIDATOR_COUNT, genesisSlot, gloasConfig, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("Forkchoice / votes from before izar", () => {
  const config = createChainForkConfig({...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 1});
  const izarSlot = SLOTS_PER_EPOCH;
  const genesisRoot = getBlockRoot(genesisSlot);
  const blockRoot = getBlockRoot(1);

  function setup(currentSlot: Slot): {forkChoice: ForkChoice; blockWeight: () => bigint | undefined} {
    const protoArray = ProtoArray.initialize(toProtoBlock(genesisSlot, "0x00", false), genesisSlot);
    protoArray.onBlock(toProtoBlock(1, genesisRoot, false, {targetRoot: genesisRoot}), 1, null);
    const forkChoice = new ForkChoice(config, {...makeStore(), currentSlot}, protoArray, VALIDATOR_COUNT, null);
    const blockWeight = () => {
      forkChoice.updateHead();
      return protoArray.getNodeDefaultStatus(blockRoot)?.weight;
    };
    return {forkChoice, blockWeight};
  }

  function vote(slot: Slot): IndexedAttestation {
    const epoch = Math.floor(slot / SLOTS_PER_EPOCH);
    return {
      attestingIndices: [0],
      data: {
        slot,
        index: 0,
        beaconBlockRoot: fromHexString(blockRoot),
        source: {epoch: 0, root: fromHexString(genesisRoot)},
        target: {epoch, root: fromHexString(epoch === 0 ? genesisRoot : blockRoot)},
      },
      signature: new Uint8Array(96),
    };
  }

  const preIzarTarget = expect.objectContaining({
    type: {
      code: ForkChoiceErrorCode.INVALID_ATTESTATION,
      err: {code: InvalidAttestationCode.PRE_IZAR_TARGET_EPOCH, targetEpoch: 0},
    },
  });

  it.each([false, true])("rejects a pre-izar target once izar started, forceImport=%s", (forceImport) => {
    const {forkChoice, blockWeight} = setup(izarSlot);
    expect(() => forkChoice.onAttestation(vote(izarSlot - 2), "", forceImport)).toThrow(preIzarTarget);
    expect(blockWeight()).toBe(0n);
  });

  it("drops queued votes of the last slot before izar, which would count from the first izar slot", () => {
    const {forkChoice, blockWeight} = setup(izarSlot - 1);
    forkChoice.onAttestation(vote(izarSlot - 1), "");
    forkChoice.updateTime(izarSlot);
    expect(blockWeight()).toBe(0n);
  });

  it("keeps votes that counted before izar", () => {
    const {forkChoice, blockWeight} = setup(izarSlot - 1);
    forkChoice.onAttestation(vote(izarSlot - 2), "");
    forkChoice.updateTime(izarSlot);
    expect(blockWeight()).toBeGreaterThan(0n);
  });

  it("accepts votes with an izar target", () => {
    const {forkChoice, blockWeight} = setup(izarSlot + 1);
    forkChoice.onAttestation(vote(izarSlot), "");
    expect(blockWeight()).toBeGreaterThan(0n);
  });
});
