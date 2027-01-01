import {describe, expect, it, vi} from "vitest";
import {BitArray, toHexString} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {getConfig} from "@lodestar/config/test-utils";
import {ExecutionStatus, PayloadStatus, ProtoArray} from "@lodestar/fork-choice";
import {
  DOMAIN_AGGREGATE_AND_PROOF,
  ForkName,
  MAX_COMMITTEES_PER_SLOT,
  SLOTS_PER_EPOCH,
  ZERO_HASH,
} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
  isAggregatorFromCommitteeLength,
} from "@lodestar/state-transition";
import {
  generateTestCachedBeaconStateOnlyValidators,
  getSecretKeyFromIndexCached,
} from "@lodestar/state-transition/test-utils";
import {phase0, ssz} from "@lodestar/types";
import {AttestationErrorCode} from "../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {
  validateApiAggregateAndProof,
  validateGossipAggregateAndProof,
  validateGossipAttestationsSameAttData,
} from "../../../../src/chain/validation/index.js";
import {getAggregateAndProofSigningRoot} from "../../../../src/chain/validation/signatureSets/index.js";
import {getAttDataFromSingleAttestationSerialized} from "../../../../src/util/sszBytes.js";
import {memoOnce, signCached} from "../../../utils/cache.js";
import {expectRejectedWithLodestarError} from "../../../utils/errors.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";
import {
  AggregateAndProofValidDataOpts,
  getAggregateAndProofValidData,
} from "../../../utils/validationData/aggregateAndProof.js";

describe("chain / validation / aggregateAndProof", () => {
  const vc = 8192;
  const stateSlot = 400;

  const UNKNOWN_ROOT = Buffer.alloc(32, 1);
  const KNOWN_TARGET_ROOT = Buffer.alloc(32, 0xd0);
  const KNOWN_BEACON_BLOCK_ROOT = Buffer.alloc(32, 0xd1);

  const getState = memoOnce(() => generateTestCachedBeaconStateOnlyValidators({vc, slot: stateSlot}));

  function getValidData(opts?: Partial<AggregateAndProofValidDataOpts>) {
    return getAggregateAndProofValidData({
      currentSlot: stateSlot,
      attSlot: opts?.currentSlot ?? stateSlot,
      attIndex: 1,
      bitIndex: 1,
      targetRoot: KNOWN_TARGET_ROOT,
      beaconBlockRoot: KNOWN_BEACON_BLOCK_ROOT,
      state: getState(),
      ...opts,
    });
  }

  it("Valid", async () => {
    const {chain, signedAggregateAndProof} = getValidData({});

    const fork = chain.config.getForkName(stateSlot);
    await validateApiAggregateAndProof(fork, chain, signedAggregateAndProof);
  });

  it("BAD_TARGET_EPOCH", async () => {
    const {chain, signedAggregateAndProof} = getValidData({});

    // Change target epoch to it doesn't match data.slot
    signedAggregateAndProof.message.aggregate.data.target.epoch += 1;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.BAD_TARGET_EPOCH);
  });

  it("PAST_SLOT", async () => {
    // Set attestation at a very old slot
    const {chain, signedAggregateAndProof} = getValidData({attSlot: stateSlot - SLOTS_PER_EPOCH - 3});

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.PAST_SLOT);
  });

  it("FUTURE_SLOT", async () => {
    // Set attestation to a future slot
    const {chain, signedAggregateAndProof} = getValidData({attSlot: stateSlot + 2});

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.FUTURE_SLOT);
  });

  it("ATTESTING_INDICES_ALREADY_KNOWN", async () => {
    const {chain, signedAggregateAndProof} = getValidData();
    const {aggregationBits} = signedAggregateAndProof.message.aggregate;
    const attData = signedAggregateAndProof.message.aggregate.data;
    // Register attester as already seen
    chain.seenAggregatedAttestations.add(
      attData.target.epoch,
      attData.index,
      toHexString(ssz.phase0.AttestationData.hashTreeRoot(attData)),
      {aggregationBits, trueBitCount: aggregationBits.getTrueBitIndexes().length},
      false
    );

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.ATTESTERS_ALREADY_KNOWN);
  });

  it("AGGREGATOR_ALREADY_KNOWN", async () => {
    const {chain, signedAggregateAndProof} = getValidData();
    // Register attester as already seen
    chain.seenAggregators.add(
      signedAggregateAndProof.message.aggregate.data.target.epoch,
      signedAggregateAndProof.message.aggregatorIndex
    );

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.AGGREGATOR_ALREADY_KNOWN);
  });

  it("UNKNOWN_BEACON_BLOCK_ROOT", async () => {
    const {chain, signedAggregateAndProof} = getValidData();
    // Set beaconBlockRoot to a root not known by the fork choice
    signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = UNKNOWN_ROOT;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT);
  });

  it("INVALID_TARGET_ROOT", async () => {
    const {chain, signedAggregateAndProof} = getValidData();
    // Set target.root to an unknown root
    signedAggregateAndProof.message.aggregate.data.target.root = UNKNOWN_ROOT;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.INVALID_TARGET_ROOT);
  });

  it("EMPTY_AGGREGATION_BITFIELD", async () => {
    const {chain, signedAggregateAndProof} = getValidData();
    // Unset all aggregationBits
    const {aggregationBits} = signedAggregateAndProof.message.aggregate;
    for (let i = 0, len = aggregationBits.bitLen; i < len; i++) {
      aggregationBits.set(i, false);
    }

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.EMPTY_AGGREGATION_BITFIELD);
  });

  // TODO: Need to manipulate state quite a bit to force modulo > 1. When the state has a low validator count
  // all validators are aggregators.
  it.skip("INVALID_AGGREGATOR", async () => {
    const {chain, signedAggregateAndProof} = getValidData();

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.INVALID_AGGREGATOR);
  });

  it("AGGREGATOR_NOT_IN_COMMITTEE", async () => {
    const attIndex = 1;
    const {chain, signedAggregateAndProof} = getValidData({attIndex});
    // Change the attestation index so the aggregator is not longer in the valid committee
    signedAggregateAndProof.message.aggregate.data.index = attIndex - 1;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.AGGREGATOR_NOT_IN_COMMITTEE);
  });

  it("WRONG_NUMBER_OF_AGGREGATION_BITS", async () => {
    const attIndex = 1;
    const {chain, signedAggregateAndProof} = getValidData({attIndex});
    const {aggregationBits} = signedAggregateAndProof.message.aggregate;
    signedAggregateAndProof.message.aggregate.aggregationBits = new BitArray(
      aggregationBits.uint8Array,
      aggregationBits.bitLen - 1
    );

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.WRONG_NUMBER_OF_AGGREGATION_BITS);
  });

  it("INVALID_SIGNATURE - selection proof sig", async () => {
    const bitIndex = 126;
    const {chain, signedAggregateAndProof} = getValidData({bitIndex});
    // Corrupt the proof while preserving the aggregator modulo check, so validation reaches the signature check.
    const invalidProof = signedAggregateAndProof.message.selectionProof.slice();
    const committeeLength = getState().epochCtx.getBeaconCommittee(
      signedAggregateAndProof.message.aggregate.data.slot,
      1
    ).length;
    const originalFirstByte = invalidProof[0];
    for (let value = 0; value <= 0xff; value++) {
      if (value === originalFirstByte) continue;
      invalidProof[0] = value;
      if (isAggregatorFromCommitteeLength(committeeLength, invalidProof)) break;
    }
    signedAggregateAndProof.message.selectionProof = invalidProof;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.INVALID_SIGNATURE);
  });

  it("INVALID_SIGNATURE - aggregate sig", async () => {
    const bitIndex = 1;
    const {chain, signedAggregateAndProof} = getValidData({bitIndex});
    // Swap the selectionProof signature with the overall sig of the object
    signedAggregateAndProof.signature = signedAggregateAndProof.message.selectionProof;

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.INVALID_SIGNATURE);
  });

  it("INVALID_SIGNATURE - attestation sig", async () => {
    const bitIndex = 1;
    const {chain, signedAggregateAndProof} = getValidData({bitIndex});
    // Change the bit index so the signature is validated against a different pubkey
    signedAggregateAndProof.message.aggregate.aggregationBits.set(bitIndex, false);
    signedAggregateAndProof.message.aggregate.aggregationBits.set(bitIndex + 1, true);

    await expectError(chain, signedAggregateAndProof, AttestationErrorCode.INVALID_SIGNATURE);
  });

  it("uses the fork-specific AggregateAndProof signing root", () => {
    const config = createBeaconConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 1}, ZERO_HASH);
    const slot = SLOTS_PER_EPOCH;
    const signedAggregateAndProof = ssz.gloas.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregatorIndex = 1;
    signedAggregateAndProof.message.selectionProof[0] = 1;
    signedAggregateAndProof.message.aggregate.data.slot = slot;
    signedAggregateAndProof.message.aggregate.data.target.epoch = 1;
    signedAggregateAndProof.message.aggregate.signature[0] = 2;
    signedAggregateAndProof.message.aggregate.aggregationBits = BitArray.fromSingleBit(4, 0);
    signedAggregateAndProof.message.aggregate.committeeBits.set(0, true);

    const domain = config.getDomainAtFork(ForkName.gloas, DOMAIN_AGGREGATE_AND_PROOF);
    const expectedRoot = computeSigningRoot(ssz.gloas.AggregateAndProof, signedAggregateAndProof.message, domain);

    expect(config.getForkTypes(slot).AggregateAndProof).toBe(ssz.gloas.AggregateAndProof);
    expect(getAggregateAndProofSigningRoot(config, 1, signedAggregateAndProof)).toEqual(expectedRoot);
  });

  describe("Gloas gossip votes for a Fulu head", () => {
    const forkEpoch = computeEpochAtSlot(stateSlot);
    const committeeIndex = 1;
    const blockRoot = toHexString(KNOWN_BEACON_BLOCK_ROOT);

    function setup() {
      const state = getState().clone();
      state.config = createBeaconConfig(getConfig(ForkName.gloas, forkEpoch), ZERO_HASH);
      const {chain, signedAggregateAndProof, validatorIndex} = getValidData({
        state,
        attIndex: committeeIndex,
        targetRoot: KNOWN_BEACON_BLOCK_ROOT,
      });
      const head = generateProtoBlock({
        slot: computeStartSlotAtEpoch(forkEpoch) - 1,
        blockRoot,
        parentBlockHash: null,
        executionPayloadBlockHash: blockRoot,
        executionPayloadNumber: 1,
        executionPayloadGasLimit: 30_000_000,
        executionStatus: ExecutionStatus.Valid,
        dataAvailabilityStatus: DataAvailabilityStatus.Available,
      });
      const protoArray = ProtoArray.initialize(head, head.slot);
      vi.spyOn(chain.forkChoice, "getBlockDefaultStatus").mockReturnValue(head);
      vi.spyOn(chain.forkChoice, "getBlockHex").mockImplementation(
        (root, status) => protoArray.getBlock(root, status) ?? null
      );
      return {chain, state, signedAggregateAndProof, validatorIndex};
    }

    it("accepts a single attestation with index 1", async () => {
      const {chain, state, signedAggregateAndProof, validatorIndex} = setup();
      const {data, signature} = signedAggregateAndProof.message.aggregate;
      const serializedData = ssz.electra.SingleAttestation.serialize({
        committeeIndex,
        attesterIndex: validatorIndex,
        data,
        signature,
      });
      const {results} = await validateGossipAttestationsSameAttData(ForkName.gloas, chain, [
        {
          attestation: null,
          serializedData,
          attSlot: stateSlot,
          attDataBase64: getAttDataFromSingleAttestationSerialized(ForkName.gloas, serializedData) as string,
          subnet: state.epochCtx.computeSubnetForSlot(stateSlot, committeeIndex),
        },
      ]);

      expect(results[0].err).toBeNull();
      expect(chain.forkChoice.getBlockHex).toHaveBeenCalledWith(blockRoot, PayloadStatus.FULL);
    });

    it("accepts an aggregate with index 1", async () => {
      const {chain, signedAggregateAndProof, validatorIndex} = setup();
      const {message} = signedAggregateAndProof;
      const committeeBits = BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT, committeeIndex);
      const signed = {
        message: {...message, aggregate: {...message.aggregate, committeeBits}},
        signature: signedAggregateAndProof.signature,
      };
      signed.signature = signCached(
        getSecretKeyFromIndexCached(validatorIndex),
        getAggregateAndProofSigningRoot(chain.config, forkEpoch, signed)
      );

      const serializedData = ssz.gloas.SignedAggregateAndProof.serialize(signed);
      const {indexedAttestation} = await validateGossipAggregateAndProof(ForkName.gloas, chain, signed, serializedData);
      expect(indexedAttestation.data.index).toBe(1);
      expect(chain.forkChoice.getBlockHex).toHaveBeenCalledWith(blockRoot, PayloadStatus.FULL);
    });
  });

  it("NON_ZERO_ATTESTATION_DATA_INDEX - pre-gloas slot on gloas topic", async () => {
    const config = createBeaconConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 4}, ZERO_HASH);
    const chain = {config} as unknown as IBeaconChain;
    const signedAggregateAndProof = ssz.gloas.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = 3 * SLOTS_PER_EPOCH;
    signedAggregateAndProof.message.aggregate.data.index = 1;
    signedAggregateAndProof.message.aggregate.committeeBits.set(0, true);

    await expectRejectedWithLodestarError(
      validateApiAggregateAndProof(ForkName.gloas, chain, signedAggregateAndProof),
      AttestationErrorCode.NON_ZERO_ATTESTATION_DATA_INDEX
    );
  });

  it("AGGREGATES_REMOVED_IN_IZAR - izar slot on heze topic", async () => {
    const config = createBeaconConfig(
      {...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 4},
      ZERO_HASH
    );
    const chain = {config} as unknown as IBeaconChain;
    const signedAggregateAndProof = ssz.heze.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = 4 * SLOTS_PER_EPOCH;

    await expectRejectedWithLodestarError(
      validateGossipAggregateAndProof(
        ForkName.heze,
        chain,
        signedAggregateAndProof,
        ssz.heze.SignedAggregateAndProof.serialize(signedAggregateAndProof)
      ),
      AttestationErrorCode.AGGREGATES_REMOVED_IN_IZAR
    );
  });

  /** Alias to reduce code duplication */
  async function expectError(
    chain: IBeaconChain,
    signedAggregateAndProof: phase0.SignedAggregateAndProof,
    errorCode: AttestationErrorCode
  ): Promise<void> {
    const fork = chain.config.getForkName(stateSlot);
    const serializedData = ssz.phase0.SignedAggregateAndProof.serialize(signedAggregateAndProof);
    await expectRejectedWithLodestarError(
      validateGossipAggregateAndProof(fork, chain, signedAggregateAndProof, serializedData),
      errorCode
    );
  }
});
