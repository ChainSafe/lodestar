import {describe, expect, it} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {ProtoBlock} from "@lodestar/fork-choice";
import {ForkName, MAX_COMMITTEES_PER_SLOT, SLOTS_PER_EPOCH, ZERO_HASH} from "@lodestar/params";
import {generateTestCachedBeaconStateOnlyValidators} from "@lodestar/state-transition/test-utils";
import {electra, ssz} from "@lodestar/types";
import {LodestarError, toRootHex} from "@lodestar/utils";
import {
  AttestationErrorCode,
  GossipAction,
  GossipActionError,
  GossipErrorCode,
} from "../../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {SeenAttestationDatas} from "../../../../../src/chain/seenCache/seenAttestationData.js";
import {
  ApiAttestation,
  GossipAttestation,
  getSeenAttDataKeyFromGossipAttestation,
  getSeenAttDataKeyFromSignedAggregateAndProof,
  validateApiAttestation,
  validateGossipAttestationsSameAttData,
} from "../../../../../src/chain/validation/index.js";
import {
  getAttDataFromAttestationSerialized,
  getAttDataFromSingleAttestationSerialized,
} from "../../../../../src/util/sszBytes.js";
import {memoOnce} from "../../../../utils/cache.js";
import {expectRejectedWithLodestarError} from "../../../../utils/errors.js";
import {AttestationValidDataOpts, getAttestationValidData} from "../../../../utils/validationData/attestation.js";

// TODO: more tests for electra
describe("validateAttestation", () => {
  const vc = 8192;
  const stateSlot = 400;

  const UNKNOWN_ROOT = Buffer.alloc(32, 1);
  const KNOWN_TARGET_ROOT = Buffer.alloc(32, 0xd0);
  const KNOWN_BEACON_BLOCK_ROOT = Buffer.alloc(32, 0xd1);

  const getState = memoOnce(() => generateTestCachedBeaconStateOnlyValidators({vc, slot: stateSlot}));

  function getValidData(opts?: Partial<AttestationValidDataOpts>) {
    return getAttestationValidData({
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
    const {chain, attestation} = getValidData();

    const fork = chain.config.getForkName(stateSlot);
    await validateApiAttestation(fork, chain, {attestation, serializedData: null});
  });

  it("INVALID_SERIALIZED_BYTES_ERROR_CODE", async () => {
    const {chain, subnet} = getValidData();
    await expectGossipError(
      chain,
      {attestation: null, serializedData: Buffer.alloc(0), attSlot: 0, attDataBase64: "invalid", subnet},
      GossipErrorCode.INVALID_SERIALIZED_BYTES_ERROR_CODE
    );
  });

  it("BAD_TARGET_EPOCH", async () => {
    const {chain, attestation, subnet} = getValidData();

    // Change target epoch to it doesn't match data.slot
    attestation.data.target.epoch += 1;
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.BAD_TARGET_EPOCH);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.BAD_TARGET_EPOCH
    );
  });

  it("PAST_SLOT", async () => {
    // Set attestation at a very old slot
    const {chain, attestation, subnet} = getValidData({attSlot: stateSlot - SLOTS_PER_EPOCH - 3});
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.PAST_SLOT);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.PAST_SLOT
    );
  });

  it("FUTURE_SLOT", async () => {
    // Set attestation to a future slot
    const {chain, attestation, subnet} = getValidData({attSlot: stateSlot + 2});
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.FUTURE_SLOT);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.FUTURE_SLOT
    );
  });

  it("NOT_EXACTLY_ONE_AGGREGATION_BIT_SET - 0 bits", async () => {
    // Unset the single aggregationBits
    const bitIndex = 1;
    const {chain, attestation, subnet} = getValidData({bitIndex});
    attestation.aggregationBits.set(bitIndex, false);
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(
      chain,
      {attestation, serializedData: null},
      AttestationErrorCode.NOT_EXACTLY_ONE_AGGREGATION_BIT_SET
    );
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.NOT_EXACTLY_ONE_AGGREGATION_BIT_SET
    );
  });

  it("NOT_EXACTLY_ONE_AGGREGATION_BIT_SET - 2 bits", async () => {
    // Set an extra bit in the attestation
    const bitIndex = 1;
    const {chain, attestation, subnet} = getValidData({bitIndex});
    attestation.aggregationBits.set(bitIndex + 1, true);
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.NOT_EXACTLY_ONE_AGGREGATION_BIT_SET
    );
  });

  it("UNKNOWN_BEACON_BLOCK_ROOT", async () => {
    const {chain, attestation, subnet} = getValidData();
    // Set beaconBlockRoot to a root not known by the fork choice
    attestation.data.beaconBlockRoot = UNKNOWN_ROOT;
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(
      chain,
      {attestation, serializedData: null},
      AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT
    );
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT
    );
  });

  it("INVALID_TARGET_ROOT", async () => {
    const {chain, attestation, subnet} = getValidData();
    // Set target.root to an unknown root
    attestation.data.target.root = UNKNOWN_ROOT;
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.INVALID_TARGET_ROOT);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.INVALID_TARGET_ROOT
    );
  });

  it("TOO_MANY_SKIPPED_SLOTS - unless voting for our head", async () => {
    const {chain, attestation, subnet} = getValidData({targetRoot: KNOWN_BEACON_BLOCK_ROOT});
    const votedBlock = chain.forkChoice.getBlockDefaultStatus(KNOWN_BEACON_BLOCK_ROOT) as ProtoBlock;
    votedBlock.slot = stateSlot - (chain.opts.maxSkipSlots as number) - 1;
    const serializedData = ssz.phase0.Attestation.serialize(attestation);
    const gossipAttestation = {
      attestation: null,
      serializedData,
      attSlot: attestation.data.slot,
      attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
      subnet,
    };

    chain.forkChoice.getHead = () => ({...votedBlock, blockRoot: toRootHex(UNKNOWN_ROOT)});
    await expectGossipError(chain, gossipAttestation, AttestationErrorCode.TOO_MANY_SKIPPED_SLOTS);

    chain.forkChoice.getHead = () => votedBlock;
    const fork = chain.config.getForkName(stateSlot);
    const {results} = await validateGossipAttestationsSameAttData(fork, chain, [gossipAttestation]);
    expect(results[0].err).toBeNull();
  });

  it("WRONG_NUMBER_OF_AGGREGATION_BITS", async () => {
    const {chain, attestation, subnet} = getValidData();
    // Increase the length of aggregationBits beyond the committee size
    attestation.aggregationBits = new BitArray(
      attestation.aggregationBits.uint8Array,
      attestation.aggregationBits.bitLen - 1
    );
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(
      chain,
      {attestation, serializedData: null},
      AttestationErrorCode.WRONG_NUMBER_OF_AGGREGATION_BITS
    );
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.WRONG_NUMBER_OF_AGGREGATION_BITS
    );
  });

  it("INVALID_SUBNET_ID", async () => {
    const {chain, attestation, subnet} = getValidData();
    // Pass a different subnet value than the correct one
    const invalidSubnet = subnet === 0 ? 1 : 0;
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet: invalidSubnet,
      },
      AttestationErrorCode.INVALID_SUBNET_ID
    );
  });

  it("ATTESTATION_ALREADY_KNOWN", async () => {
    const {chain, attestation, subnet, validatorIndex} = getValidData();
    // Register attester as already seen
    chain.seenAttesters.add(attestation.data.target.epoch, validatorIndex);
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.ATTESTATION_ALREADY_KNOWN);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.ATTESTATION_ALREADY_KNOWN
    );
  });

  it("INVALID_SIGNATURE", async () => {
    const bitIndex = 1;
    const {chain, attestation, subnet} = getValidData({bitIndex});
    // Change the bit index so the signature is validated against a different pubkey
    attestation.aggregationBits.set(bitIndex, false);
    attestation.aggregationBits.set(bitIndex + 1, true);
    const serializedData = ssz.phase0.Attestation.serialize(attestation);

    await expectApiError(chain, {attestation, serializedData: null}, AttestationErrorCode.INVALID_SIGNATURE);
    await expectGossipError(
      chain,
      {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromAttestationSerialized(serializedData) as string,
        subnet,
      },
      AttestationErrorCode.INVALID_SIGNATURE
    );
  });

  it("NON_ZERO_ATTESTATION_DATA_INDEX - pre-gloas slot on gloas topic", async () => {
    const config = createBeaconConfig({...defaultConfig, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 4}, ZERO_HASH);
    const chain = {config} as unknown as IBeaconChain;
    const attestation = ssz.electra.SingleAttestation.defaultValue();
    attestation.data.slot = 3 * SLOTS_PER_EPOCH;
    attestation.data.index = 1;

    await expectRejectedWithLodestarError(
      validateApiAttestation(ForkName.gloas, chain, {attestation, serializedData: null}),
      AttestationErrorCode.NON_ZERO_ATTESTATION_DATA_INDEX
    );
  });

  /** Alias to reduce code duplication */
  async function expectApiError(
    chain: IBeaconChain,
    attestationOrBytes: ApiAttestation,
    errorCode: string
  ): Promise<void> {
    const fork = chain.config.getForkName(stateSlot);
    await expectRejectedWithLodestarError(validateApiAttestation(fork, chain, attestationOrBytes), errorCode);
  }

  async function expectGossipError(
    chain: IBeaconChain,
    attestationOrBytes: GossipAttestation,
    errorCode: string
  ): Promise<void> {
    const fork = chain.config.getForkName(stateSlot);
    const {results} = await validateGossipAttestationsSameAttData(fork, chain, [attestationOrBytes]);
    expect(results.length).toEqual(1);
    expect((results[0].err as LodestarError<{code: string}>).type.code).toEqual(errorCode);
  }
});

describe("validateGossipAttestationsSameAttData electra committee index", () => {
  const vc = 8192;
  const stateSlot = 400;
  const KNOWN_TARGET_ROOT = Buffer.alloc(32, 0xd0);
  const KNOWN_BEACON_BLOCK_ROOT = Buffer.alloc(32, 0xd1);

  const getState = memoOnce(() => generateTestCachedBeaconStateOnlyValidators({vc, slot: stateSlot}));

  function getGossipSingleAttestation(bitIndex: number): {chain: IBeaconChain; gossipAttestation: GossipAttestation} {
    const {chain, attestation, subnet, validatorIndex} = getAttestationValidData({
      currentSlot: stateSlot,
      attSlot: stateSlot,
      attIndex: 0,
      bitIndex,
      targetRoot: KNOWN_TARGET_ROOT,
      beaconBlockRoot: KNOWN_BEACON_BLOCK_ROOT,
      state: getState(),
    });
    const singleAttestation: electra.SingleAttestation = {
      committeeIndex: 0,
      attesterIndex: validatorIndex,
      data: attestation.data,
      signature: attestation.signature,
    };
    const serializedData = ssz.electra.SingleAttestation.serialize(singleAttestation);
    return {
      chain: {...chain, seenAttestationDatas: new SeenAttestationDatas(null)} as IBeaconChain,
      gossipAttestation: {
        attestation: null,
        serializedData,
        attSlot: stateSlot,
        attDataBase64: getAttDataFromSingleAttestationSerialized(serializedData) as string,
        subnet,
      },
    };
  }

  function withCommitteeIndex(gossipAttestation: GossipAttestation, committeeIndex: bigint): GossipAttestation {
    const serializedData = Uint8Array.from(gossipAttestation.serializedData);
    new DataView(serializedData.buffer).setBigUint64(0, committeeIndex, true);
    return {...gossipAttestation, serializedData};
  }

  async function validate(chain: IBeaconChain, gossipAttestation: GossipAttestation): Promise<Error | null> {
    const {results} = await validateGossipAttestationsSameAttData(ForkName.electra, chain, [gossipAttestation]);
    expect(results.length).toEqual(1);
    return results[0].err;
  }

  async function warmUpCache(chain: IBeaconChain, gossipAttestation: GossipAttestation): Promise<void> {
    expect(await validate(chain, gossipAttestation)).toBeNull();
    expect(chain.seenAttestationDatas.get(stateSlot, 0, gossipAttestation.attDataBase64)).not.toBeNull();
  }

  it("accepts a valid committee index with cached attestation data", async () => {
    const {chain, gossipAttestation: cachedAttestation} = getGossipSingleAttestation(0);
    const {gossipAttestation} = getGossipSingleAttestation(1);

    await warmUpCache(chain, cachedAttestation);
    expect(await validate(chain, gossipAttestation)).toBeNull();
  });

  it.each([2n ** 32n, 2n ** 32n + 1n, 2n ** 64n - 1n, BigInt(MAX_COMMITTEES_PER_SLOT)])(
    "rejects committee index %s with cached attestation data",
    async (committeeIndex) => {
      const {chain, gossipAttestation: cachedAttestation} = getGossipSingleAttestation(0);
      const {gossipAttestation} = getGossipSingleAttestation(1);

      await warmUpCache(chain, cachedAttestation);
      const err = await validate(chain, withCommitteeIndex(gossipAttestation, committeeIndex));
      expect(err).toBeInstanceOf(GossipActionError);
      expect((err as GossipActionError<{code: string}>).action).toEqual(GossipAction.REJECT);
    }
  );
});

describe("getSeenAttDataKey", () => {
  const slot = 100;
  const index = 0;
  const blockRoot = Buffer.alloc(32, 1);

  it("phase0", () => {
    const attestationData = ssz.phase0.AttestationData.defaultValue();
    attestationData.slot = slot;
    attestationData.index = index;
    attestationData.beaconBlockRoot = blockRoot;
    const attestation = ssz.phase0.Attestation.defaultValue();
    attestation.data = attestationData;
    const attDataBase64 = Buffer.from(ssz.phase0.AttestationData.serialize(attestationData)).toString("base64");
    const attestationBytes = ssz.phase0.Attestation.serialize(attestation);
    const gossipAttestation = {attDataBase64, serializedData: attestationBytes, attSlot: slot} as GossipAttestation;

    const signedAggregateAndProof = ssz.phase0.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = slot;
    signedAggregateAndProof.message.aggregate.data.index = index;
    signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = blockRoot;
    const aggregateAndProofBytes = ssz.phase0.SignedAggregateAndProof.serialize(signedAggregateAndProof);

    expect(getSeenAttDataKeyFromGossipAttestation(gossipAttestation)).toEqual(
      getSeenAttDataKeyFromSignedAggregateAndProof(ForkName.phase0, aggregateAndProofBytes)
    );
  });

  it("electra", () => {
    const attestationData = ssz.phase0.AttestationData.defaultValue();
    attestationData.slot = slot;
    attestationData.index = index;
    attestationData.beaconBlockRoot = blockRoot;
    const attestation = ssz.electra.Attestation.defaultValue();
    attestation.data = attestationData;
    const attDataBase64 = Buffer.from(ssz.phase0.AttestationData.serialize(attestationData)).toString("base64");
    const attestationBytes = ssz.electra.Attestation.serialize(attestation);
    const gossipAttestation = {attDataBase64, serializedData: attestationBytes, attSlot: slot} as GossipAttestation;

    const signedAggregateAndProof = ssz.electra.SignedAggregateAndProof.defaultValue();
    signedAggregateAndProof.message.aggregate.data.slot = slot;
    signedAggregateAndProof.message.aggregate.data.index = index;
    signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = blockRoot;
    const aggregateAndProofBytes = ssz.electra.SignedAggregateAndProof.serialize(signedAggregateAndProof);

    expect(getSeenAttDataKeyFromGossipAttestation(gossipAttestation)).toEqual(
      getSeenAttDataKeyFromSignedAggregateAndProof(ForkName.electra, aggregateAndProofBytes)
    );
  });
});
