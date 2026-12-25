import {Mock, beforeAll, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {IForkChoice} from "@lodestar/fork-choice";
import {type PubkeyCache} from "@lodestar/native/pubkeys";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {
  BUILDER_INDEX_SELF_BUILD,
  DOMAIN_BEACON_ATTESTER,
  DOMAIN_BEACON_PROPOSER,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
  SLOTS_PER_EPOCH,
  XMSS_DEPOSIT_PREFIX_LENGTH,
  XMSS_PUBKEY_SIZE,
  XMSS_SIGNATURE_SIZE,
  ZERO_HASH,
} from "@lodestar/params";
import {
  EpochShuffling,
  IBeaconStateView,
  IBeaconStateViewGloas,
  SignatureSetType,
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
  createIndexedSignatureSetFromComponents,
  createSingleSignatureSetFromComponents,
  getExecutionPayloadEnvelopeSigningRoot,
  getPayloadAttestationDataSigningRoot,
} from "@lodestar/state-transition";
import {Epoch, Root, RootHex, Slot, ValidatorIndex, izar, phase0, ssz} from "@lodestar/types";
import {LodestarError, fromHex, toRootHex} from "@lodestar/utils";
import {verifyExecutionPayloadEnvelopeSignature} from "../../../../src/chain/blocks/verifyExecutionPayloadEnvelope.js";
import {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {BeaconChain} from "../../../../src/chain/chain.js";
import {AttestationErrorCode} from "../../../../src/chain/errors/attestationError.js";
import {AttesterSlashingErrorCode} from "../../../../src/chain/errors/attesterSlashingError.js";
import {PayloadAttestationErrorCode} from "../../../../src/chain/errors/payloadAttestation.js";
import {ProposerSlashingErrorCode} from "../../../../src/chain/errors/proposerSlashingError.js";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {OpPool} from "../../../../src/chain/opPools/index.js";
import {defaultChainOptions} from "../../../../src/chain/options.js";
import {IStateRegenerator} from "../../../../src/chain/regen/index.js";
import {SeenAttesters, SeenPayloadAttesters} from "../../../../src/chain/seenCache/index.js";
import {SeenAttestationDatas} from "../../../../src/chain/seenCache/seenAttestationData.js";
import {ShufflingCache} from "../../../../src/chain/shufflingCache.js";
import {
  GossipAttestation,
  getAttestationDataSigningRoot,
  validateApiAttestation,
  validateGossipAttestationsSameAttData,
} from "../../../../src/chain/validation/attestation.js";
import {validateGossipAttesterSlashing} from "../../../../src/chain/validation/attesterSlashing.js";
import {hasValidSignatureCounts} from "../../../../src/chain/validation/block.js";
import {validateGossipPayloadAttestationMessage} from "../../../../src/chain/validation/payloadAttestationMessage.js";
import {validateGossipProposerSlashing} from "../../../../src/chain/validation/proposerSlashing.js";
import {verifyXmssSignatureSet, xmssMessage} from "../../../../src/chain/xmss.js";
import {getAttDataFromSingleAttestationSerialized} from "../../../../src/util/sszBytes.js";
import {ClockStatic} from "../../../utils/clock.js";
import {expectRejectedWithLodestarError} from "../../../utils/errors.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

function getIzarConfig(izarForkEpoch = 0): BeaconConfig {
  return createBeaconConfig(
    {
      ...defaultConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: izarForkEpoch,
    },
    ZERO_HASH
  );
}

/** Validators 10 and 11 hold leanXMSS keys */
const validatorIndices = [10, 11];
const keys = new Map<ValidatorIndex, XmssSecretKey>();
const pubkeyCache = {
  getXmssPubkey(index: ValidatorIndex): Uint8Array | undefined {
    return keys.get(index)?.publicKey();
  },
} as Partial<PubkeyCache> as PubkeyCache;
/** A cache that holds the key of the other validator, as a cache can when branches give a validator different keys */
const swappedPubkeyCache = {
  getXmssPubkey(index: ValidatorIndex): Uint8Array | undefined {
    return keys.get(index === 10 ? 11 : 10)?.publicKey();
  },
} as Partial<PubkeyCache> as PubkeyCache;

beforeAll(async () => {
  for (const index of validatorIndices) {
    keys.set(index, await XmssSecretKey.generate(new Uint8Array(32).fill(index), 0, 7));
  }
});

async function sign(index: ValidatorIndex, signingRoot: Root, leaf = 0): Promise<Uint8Array> {
  const key = keys.get(index);
  if (key === undefined) throw Error(`No key for validator ${index}`);
  return key.sign(xmssMessage(signingRoot), leaf);
}

/** A slashable validator whose key in the state is its leanXMSS key, if it has one */
function slashableValidator(index: ValidatorIndex): phase0.Validator {
  const pubkey = new Uint8Array(XMSS_DEPOSIT_PREFIX_LENGTH + XMSS_PUBKEY_SIZE);
  const xmssPubkey = keys.get(index)?.publicKey();
  if (xmssPubkey !== undefined) pubkey.set(xmssPubkey, XMSS_DEPOSIT_PREFIX_LENGTH);
  return {
    ...ssz.phase0.Validator.defaultValue(),
    pubkey,
    activationEpoch: 0,
    exitEpoch: FAR_FUTURE_EPOCH,
    withdrawableEpoch: FAR_FUTURE_EPOCH,
  };
}

/**
 * A chain in the first Izar slot `slot` with a head block from before the upgrade. It has not run the upgrade yet, which
 * loads the leanXMSS keys into the cache
 */
function getChainBeforeUpgrade(slot: Slot): {chain: IBeaconChain; getBlockSlotState: Mock} {
  const head = generateProtoBlock({slot: slot - 1});
  const headState = {
    forkName: ForkName.heze,
    slot: head.slot,
    epoch: computeEpochAtSlot(head.slot),
    validatorCount: 64,
    getValidator: (index: ValidatorIndex) => ({...slashableValidator(index), pubkey: new Uint8Array(48).fill(index)}),
  } as Partial<IBeaconStateView> as IBeaconStateView;
  const upgradedState = {
    ...headState,
    forkName: ForkName.izar,
    slot,
    epoch: computeEpochAtSlot(slot),
    getValidator: slashableValidator,
  } as Partial<IBeaconStateView> as IBeaconStateView;
  const getBlockSlotState = vi.fn(async () => upgradedState);
  const chain: IBeaconChain = {
    config: getIzarConfig(computeEpochAtSlot(slot)),
    opts: defaultChainOptions,
    clock: new ClockStatic(slot),
    pubkeyCache: {getXmssPubkey: () => undefined} as Partial<PubkeyCache> as PubkeyCache,
    opPool: {
      hasSeenAttesterSlashing: () => false,
      hasSeenProposerSlashing: () => false,
    } as Partial<OpPool> as OpPool,
    forkChoice: {getHead: () => head} as Partial<IForkChoice> as IForkChoice,
    regen: {
      getClosestHeadState: () => headState,
      getBlockSlotState,
    } as Partial<IStateRegenerator> as IStateRegenerator,
    getHeadState: () => BeaconChain.prototype.getHeadState.call(chain),
    getHeadStateAtEpoch: (...args) => BeaconChain.prototype.getHeadStateAtEpoch.apply(chain as BeaconChain, args),
  } as Partial<IBeaconChain> as IBeaconChain;
  return {chain, getBlockSlotState};
}

describe("izar gossip validation", () => {
  describe("verifyXmssSignatureSet", () => {
    it("verifies indexed and single sets and rejects keys and signatures of other sizes", async () => {
      const signingRoot = Buffer.alloc(32, 0xaa);
      const signature = await sign(10, signingRoot);
      expect(
        verifyXmssSignatureSet(pubkeyCache, createIndexedSignatureSetFromComponents(10, signingRoot, signature))
      ).toBe(true);
      expect(
        verifyXmssSignatureSet(pubkeyCache, createIndexedSignatureSetFromComponents(11, signingRoot, signature))
      ).toBe(false);
      expect(
        verifyXmssSignatureSet(pubkeyCache, createIndexedSignatureSetFromComponents(12, signingRoot, signature))
      ).toBe(false);
      const publicKey = keys.get(10)?.publicKey() ?? new Uint8Array();
      expect(
        verifyXmssSignatureSet(pubkeyCache, createSingleSignatureSetFromComponents(publicKey, signingRoot, signature))
      ).toBe(true);
      expect(
        verifyXmssSignatureSet(
          pubkeyCache,
          createSingleSignatureSetFromComponents(new Uint8Array(48), signingRoot, signature)
        )
      ).toBe(false);
      expect(
        verifyXmssSignatureSet(pubkeyCache, {
          type: SignatureSetType.indexed,
          index: 10,
          signingRoot,
          signature: signature.subarray(0, 96),
        })
      ).toBe(false);
    });
  });

  describe("beacon_attestation", () => {
    const attEpoch = 2;
    const attSlot = computeStartSlotAtEpoch(attEpoch) + 5;
    const blockRoot = Buffer.alloc(32, 0xd1);
    const targetRoot = Buffer.alloc(32, 0xd0);
    const decisionRoot = toRootHex(Buffer.alloc(32, 0xd2));
    const committee = Uint32Array.from([12, 10, 11]);

    function getChain(opts: {izarForkEpoch?: number; currentSlot?: Slot; headSlot?: Slot} = {}): IBeaconChain {
      const headBlock = generateProtoBlock({
        slot: attSlot,
        blockRoot: toRootHex(blockRoot),
        targetRoot: toRootHex(targetRoot),
      });
      const forkChoice = {
        getBlockDefaultStatus: (root: Root) => (toRootHex(root) === headBlock.blockRoot ? headBlock : null),
        getHead: () => ({...headBlock, slot: opts.headSlot ?? attSlot}),
        getDependentRoot: () => decisionRoot,
      } as Partial<IForkChoice> as IForkChoice;
      const shuffling: EpochShuffling = {
        epoch: attEpoch,
        activeIndices: committee,
        shuffling: committee,
        committees: Array.from({length: SLOTS_PER_EPOCH}, () => [committee]),
        committeesPerSlot: 1,
      };
      const config = getIzarConfig(opts.izarForkEpoch);
      return {
        config,
        clock: new ClockStatic(opts.currentSlot ?? attSlot),
        forkChoice,
        seenAttesters: new SeenAttesters(),
        seenAttestationDatas: new SeenAttestationDatas(null, 0, 0),
        shufflingCache: new ShufflingCache(config, null, null, {}, [{shuffling, decisionRoot}]),
        pubkeyCache,
        opts: defaultChainOptions,
      } as Partial<IBeaconChain> as IBeaconChain;
    }

    async function getAttestation(
      chain: IBeaconChain,
      attesterIndex: ValidatorIndex,
      leaf = 0
    ): Promise<izar.SingleAttestation> {
      const data: phase0.AttestationData = {
        slot: attSlot,
        index: 0,
        beaconBlockRoot: blockRoot,
        source: {epoch: 0, root: ZERO_HASH},
        target: {epoch: attEpoch, root: targetRoot},
      };
      const signature = await sign(attesterIndex, getAttestationDataSigningRoot(chain.config, data), leaf);
      return {committeeIndex: 0, attesterIndex, data, signature};
    }

    function toGossip(attestation: izar.SingleAttestation, subnet = 0): GossipAttestation {
      const serializedData = ssz.izar.SingleAttestation.serialize(attestation);
      return {
        attestation: null,
        serializedData,
        attSlot: attestation.data.slot,
        attDataBase64: getAttDataFromSingleAttestationSerialized(ForkName.izar, serializedData) as string,
        subnet,
      };
    }

    async function validateGossip(chain: IBeaconChain, attestations: GossipAttestation[]): Promise<(string | null)[]> {
      const {results} = await validateGossipAttestationsSameAttData(ForkName.izar, chain, attestations);
      return results.map((result) => (result.err ? (result.err as LodestarError<{code: string}>).type.code : null));
    }

    it("accepts attestations on the one subnet and verifies each leanXMSS signature of a batch", async () => {
      const chain = getChain();
      const valid = await getAttestation(chain, 10);
      // Signed by validator 10 for validator 11
      const forged = {...(await getAttestation(chain, 10, 1)), attesterIndex: 11};
      expect(await validateGossip(chain, [toGossip(valid), toGossip(forged)])).toEqual([
        null,
        AttestationErrorCode.INVALID_SIGNATURE,
      ]);

      const {results} = await validateGossipAttestationsSameAttData(ForkName.izar, getChain(), [toGossip(valid)]);
      expect(results[0].err).toBeNull();
      if (results[0].err === null) {
        expect(results[0].result.subnet).toBe(0);
        expect(results[0].result.validatorCommitteeIndex).toBe(1);
      }
    });

    it("accepts an attestation from the api", async () => {
      const chain = getChain();
      const attestation = await getAttestation(chain, 11);
      const result = await validateApiAttestation(ForkName.izar, chain, {attestation, serializedData: null});
      expect(result.subnet).toBe(0);
      await expectRejectedWithLodestarError(
        validateApiAttestation(ForkName.izar, getChain(), {
          attestation: {...attestation, signature: new Uint8Array(XMSS_SIGNATURE_SIZE)},
          serializedData: null,
        }),
        AttestationErrorCode.INVALID_SIGNATURE
      );
    });

    it("rejects an attestation for another subnet", async () => {
      const chain = getChain();
      expect(await validateGossip(chain, [toGossip(await getAttestation(chain, 10), 1)])).toEqual([
        AttestationErrorCode.INVALID_SUBNET_ID,
      ]);
    });

    it("ignores an attestation whose target epoch the head state no longer holds", async () => {
      const chain = getChain({headSlot: computeStartSlotAtEpoch(attEpoch + 2)});
      expect(await validateGossip(chain, [toGossip(await getAttestation(chain, 10))])).toEqual([
        AttestationErrorCode.TARGET_EPOCH_BEFORE_HEAD_PREVIOUS_EPOCH,
      ]);
    });

    it("ignores an attestation for an epoch before the upgrade", async () => {
      const chain = getChain({izarForkEpoch: attEpoch + 1});
      expect(await validateGossip(chain, [toGossip(await getAttestation(chain, 10))])).toEqual([
        AttestationErrorCode.PRE_IZAR_TARGET_EPOCH,
      ]);
    });
  });

  describe("beacon_attestation of the upgrade epoch", () => {
    const izarForkEpoch = 3;
    const attSlot = computeStartSlotAtEpoch(izarForkEpoch) + 2;
    const lastBlockBeforePreviousEpoch = generateProtoBlock({
      slot: computeStartSlotAtEpoch(izarForkEpoch - 1) - 1,
      blockRoot: toRootHex(Buffer.alloc(32, 0xb0)),
    });
    const lastBlockBeforeUpgrade = generateProtoBlock({
      slot: computeStartSlotAtEpoch(izarForkEpoch) - 1,
      blockRoot: toRootHex(Buffer.alloc(32, 0xb1)),
    });

    function getShuffling(epoch: Epoch, committee: ValidatorIndex[]): EpochShuffling {
      const indices = Uint32Array.from(committee);
      return {
        epoch,
        activeIndices: indices,
        shuffling: indices,
        committees: Array.from({length: SLOTS_PER_EPOCH}, () => [indices]),
        committeesPerSlot: 1,
      };
    }

    function getStateView(epoch: Epoch, roots: RootHex[], shufflings: EpochShuffling[]): IBeaconStateView {
      return {
        epoch,
        previousDecisionRoot: roots[0],
        currentDecisionRoot: roots[1],
        nextDecisionRoot: roots[2],
        getPreviousShuffling: () => shufflings[0],
        getCurrentShuffling: () => shufflings[1],
        getNextShuffling: () => shufflings[2],
        getShufflingDecisionRoot: (shufflingEpoch: Epoch) => roots[shufflingEpoch - epoch + 1],
        getShufflingAtEpoch: (shufflingEpoch: Epoch) => shufflings[shufflingEpoch - epoch + 1],
      } as Partial<IBeaconStateView> as IBeaconStateView;
    }

    // The upgrade exits validators 12 and 13 and draws validators 10 and 11 from the attesting sets
    function getUpgradedState(decisionRoot: RootHex): IBeaconStateView {
      return getStateView(
        izarForkEpoch,
        ["0x02", decisionRoot, decisionRoot],
        [
          getShuffling(izarForkEpoch - 1, []),
          getShuffling(izarForkEpoch, [11, 10]),
          getShuffling(izarForkEpoch + 1, [11, 10]),
        ]
      );
    }

    function getChain(): {chain: IBeaconChain; getBlockSlotState: Mock} {
      const config = getIzarConfig(izarForkEpoch);
      const shufflingCache = new ShufflingCache(config);
      shufflingCache.processState(
        getStateView(
          izarForkEpoch - 1,
          ["0x01", "0x02", lastBlockBeforePreviousEpoch.blockRoot],
          [
            getShuffling(izarForkEpoch - 2, [12, 13]),
            getShuffling(izarForkEpoch - 1, [12, 13]),
            getShuffling(izarForkEpoch, [12, 13]),
          ]
        )
      );
      shufflingCache.processState(getUpgradedState(lastBlockBeforeUpgrade.blockRoot));
      const getBlockSlotState = vi.fn(async () => getUpgradedState(lastBlockBeforePreviousEpoch.blockRoot));
      const chain: IBeaconChain = {
        config,
        clock: new ClockStatic(attSlot),
        forkChoice: {
          getBlockDefaultStatus: (root: Root) =>
            toRootHex(root) === lastBlockBeforePreviousEpoch.blockRoot ? lastBlockBeforePreviousEpoch : null,
          getHead: () => lastBlockBeforeUpgrade,
        } as Partial<IForkChoice> as IForkChoice,
        seenAttesters: new SeenAttesters(),
        seenAttestationDatas: new SeenAttestationDatas(null, 0, 0),
        shufflingCache,
        pubkeyCache,
        // With 32 slots per epoch the vote is more than the default maxSkipSlots after its head
        opts: {...defaultChainOptions, maxSkipSlots: 2 * SLOTS_PER_EPOCH},
        regen: {getBlockSlotState} as Partial<IStateRegenerator> as IStateRegenerator,
        regenStateForAttestationVerification: (...args) =>
          BeaconChain.prototype.regenStateForAttestationVerification.apply(chain as BeaconChain, args),
      } as Partial<IBeaconChain> as IBeaconChain;
      return {chain, getBlockSlotState};
    }

    async function getAttestation(chain: IBeaconChain, attesterIndex: ValidatorIndex): Promise<izar.SingleAttestation> {
      const headRoot = fromHex(lastBlockBeforePreviousEpoch.blockRoot);
      const data: phase0.AttestationData = {
        slot: attSlot,
        index: 0,
        beaconBlockRoot: headRoot,
        source: {epoch: 0, root: ZERO_HASH},
        target: {epoch: izarForkEpoch, root: headRoot},
      };
      const signature = await sign(attesterIndex, getAttestationDataSigningRoot(chain.config, data));
      return {committeeIndex: 0, attesterIndex, data, signature};
    }

    it("verifies a vote for the last block before the epoch before the upgrade against its upgraded committee", async () => {
      const {chain, getBlockSlotState} = getChain();

      const result = await validateApiAttestation(ForkName.izar, chain, {
        attestation: await getAttestation(chain, 10),
        serializedData: null,
      });
      expect(result.validatorCommitteeIndex).toBe(1);
      expect(getBlockSlotState).toHaveBeenCalledOnce();
      expect(getBlockSlotState.mock.calls[0].slice(0, 2)).toEqual([
        lastBlockBeforePreviousEpoch,
        computeStartSlotAtEpoch(izarForkEpoch),
      ]);

      const next = await validateApiAttestation(ForkName.izar, chain, {
        attestation: await getAttestation(chain, 11),
        serializedData: null,
      });
      expect(next.validatorCommitteeIndex).toBe(0);
      expect(getBlockSlotState).toHaveBeenCalledOnce();
    });
  });

  describe("beacon_block signature counts", () => {
    it("bounds the attestation and attester slashing signatures of a block", () => {
      const body = ssz.izar.BeaconBlockBody.defaultValue();
      const attestation = ssz.izar.Attestation.defaultValue();
      attestation.aggregationBits = BitArray.fromBoolArray(
        Array.from({length: MAX_ATTESTATION_SIGNATURES_PER_BLOCK}, () => true)
      );
      body.attestations = [attestation];
      expect(hasValidSignatureCounts(body)).toBe(true);

      const slashing = ssz.izar.AttesterSlashing.defaultValue();
      slashing.attestation1.attestingIndices = [0];
      body.attesterSlashings = [slashing];
      expect(hasValidSignatureCounts(body)).toBe(false);

      body.attestations = [];
      slashing.attestation1.attestingIndices = Array.from(
        {length: MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK},
        (_, i) => i
      );
      expect(hasValidSignatureCounts(body)).toBe(true);
      slashing.attestation2.attestingIndices = [0];
      expect(hasValidSignatureCounts(body)).toBe(false);
    });
  });

  describe("attester_slashing", () => {
    const slot = computeStartSlotAtEpoch(3);
    const config = getIzarConfig();

    function getChain(cache = pubkeyCache): IBeaconChain {
      return {
        config,
        opts: defaultChainOptions,
        clock: new ClockStatic(slot),
        pubkeyCache: cache,
        opPool: {hasSeenAttesterSlashing: () => false} as Partial<OpPool> as OpPool,
        getHeadStateAtEpoch: async () =>
          ({
            forkName: ForkName.izar,
            slot,
            epoch: 3,
            validatorCount: 64,
            getValidator: (index: ValidatorIndex) => slashableValidator(index),
          }) as Partial<IBeaconStateView> as IBeaconStateView,
      } as Partial<IBeaconChain> as IBeaconChain;
    }

    async function getSlashing(): Promise<izar.AttesterSlashing> {
      const slashing = ssz.izar.AttesterSlashing.defaultValue();
      slashing.attestation2.data.beaconBlockRoot = Buffer.alloc(32, 1);
      for (const [leaf, attestation] of [slashing.attestation1, slashing.attestation2].entries()) {
        attestation.attestingIndices = validatorIndices;
        attestation.data.target.epoch = BigInt(computeEpochAtSlot(slot));
        const domain = config.getDomain(slot, DOMAIN_BEACON_ATTESTER, slot);
        const signingRoot = computeSigningRoot(ssz.phase0.AttestationDataBigint, attestation.data, domain);
        attestation.signature = await Promise.all(validatorIndices.map((index) => sign(index, signingRoot, leaf)));
      }
      return slashing;
    }

    it("accepts a slashing with a leanXMSS signature of each attester", async () => {
      await expect(validateGossipAttesterSlashing(getChain(), await getSlashing())).resolves.toHaveLength(2);
    });

    it("verifies each attester with its key in the head state, not the cached one", async () => {
      await expect(
        validateGossipAttesterSlashing(getChain(swappedPubkeyCache), await getSlashing())
      ).resolves.toHaveLength(2);
    });

    it("verifies a slashing against the upgraded head state while the head block is from before the upgrade", async () => {
      const {chain, getBlockSlotState} = getChainBeforeUpgrade(slot);
      await expect(validateGossipAttesterSlashing(chain, await getSlashing())).resolves.toHaveLength(2);
      expect(getBlockSlotState).toHaveBeenCalledOnce();
      expect(getBlockSlotState.mock.calls[0].slice(0, 2)).toEqual([chain.forkChoice.getHead(), slot]);
    });

    it("rejects a slashing with more signatures than a block can include", async () => {
      const slashing = ssz.izar.AttesterSlashing.defaultValue();
      slashing.attestation1.attestingIndices = Array.from(
        {length: MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK},
        (_, i) => i
      );
      slashing.attestation2.attestingIndices = [0];
      await expectRejectedWithLodestarError(
        validateGossipAttesterSlashing(getChain(), slashing),
        AttesterSlashingErrorCode.TOO_MANY_SIGNATURES
      );
    });

    it("rejects a slashing without one signature for each attester", async () => {
      const slashing = await getSlashing();
      slashing.attestation2.signature = slashing.attestation2.signature.slice(1);
      await expectRejectedWithLodestarError(
        validateGossipAttesterSlashing(getChain(), slashing),
        AttesterSlashingErrorCode.INVALID
      );
    });

    it("rejects a slashing with a signature of another attester", async () => {
      const slashing = await getSlashing();
      slashing.attestation1.signature.reverse();
      await expectRejectedWithLodestarError(
        validateGossipAttesterSlashing(getChain(), slashing),
        AttesterSlashingErrorCode.INVALID_SIGNATURE
      );
    });
  });

  describe("proposer_slashing", () => {
    const slot = computeStartSlotAtEpoch(3);
    const config = getIzarConfig();

    function getChain(cache = pubkeyCache): IBeaconChain {
      return {
        config,
        clock: new ClockStatic(slot),
        pubkeyCache: cache,
        opPool: {hasSeenProposerSlashing: () => false} as Partial<OpPool> as OpPool,
        getHeadStateAtEpoch: async () =>
          ({
            forkName: ForkName.izar,
            slot,
            validatorCount: 64,
            getValidator: (index: ValidatorIndex) => slashableValidator(index),
          }) as Partial<IBeaconStateView> as IBeaconStateView,
      } as Partial<IBeaconChain> as IBeaconChain;
    }

    async function getSlashing(): Promise<izar.ProposerSlashing> {
      const slashing = ssz.izar.ProposerSlashing.defaultValue();
      slashing.signedHeader2.message.stateRoot = Buffer.alloc(32, 1);
      for (const [leaf, signedHeader] of [slashing.signedHeader1, slashing.signedHeader2].entries()) {
        signedHeader.message.slot = BigInt(slot);
        signedHeader.message.proposerIndex = 10;
        const domain = config.getDomain(slot, DOMAIN_BEACON_PROPOSER, slot);
        const signingRoot = computeSigningRoot(ssz.phase0.BeaconBlockHeaderBigint, signedHeader.message, domain);
        signedHeader.signature = await sign(10, signingRoot, leaf);
      }
      return slashing;
    }

    it("accepts headers signed with the proposer's leanXMSS key", async () => {
      await expect(validateGossipProposerSlashing(getChain(), await getSlashing())).resolves.toBeDefined();
    });

    it("verifies the headers with the proposer's key in the head state, not the cached one", async () => {
      await expect(
        validateGossipProposerSlashing(getChain(swappedPubkeyCache), await getSlashing())
      ).resolves.toBeDefined();
    });

    it("verifies the headers against the upgraded head state while the head block is from before the upgrade", async () => {
      const {chain, getBlockSlotState} = getChainBeforeUpgrade(slot);
      await expect(validateGossipProposerSlashing(chain, await getSlashing())).resolves.toBeDefined();
      expect(getBlockSlotState).toHaveBeenCalledOnce();
      expect(getBlockSlotState.mock.calls[0].slice(0, 2)).toEqual([chain.forkChoice.getHead(), slot]);
    });

    it("rejects a header signed by another key", async () => {
      const slashing = await getSlashing();
      slashing.signedHeader2.message.proposerIndex = 11;
      slashing.signedHeader1.message.proposerIndex = 11;
      await expectRejectedWithLodestarError(
        validateGossipProposerSlashing(getChain(), slashing),
        ProposerSlashingErrorCode.INVALID_SIGNATURE
      );
    });
  });

  describe("payload_attestation_message", () => {
    const slot = computeStartSlotAtEpoch(3) + 1;

    function getChain(izarForkEpoch = 0): IBeaconChain {
      const block = generateProtoBlock({slot, blockRoot: toRootHex(Buffer.alloc(32, 0xd1))});
      return {
        config: getIzarConfig(izarForkEpoch),
        clock: new ClockStatic(slot),
        pubkeyCache,
        seenPayloadAttesters: new SeenPayloadAttesters(),
        forkChoice: {getBlockDefaultStatus: () => block} as Partial<IForkChoice> as IForkChoice,
        regen: {
          getStateSync: () =>
            ({
              forkName: ForkName.izar,
              getIndicesInPayloadTimelinessCommittee: (index: ValidatorIndex) => (index === 10 ? [3, 7] : []),
            }) as Partial<IBeaconStateView> as IBeaconStateView,
        } as Partial<IStateRegenerator> as IStateRegenerator,
      } as Partial<IBeaconChain> as IBeaconChain;
    }

    async function getMessage(
      chain: IBeaconChain,
      validatorIndex: ValidatorIndex
    ): Promise<izar.PayloadAttestationMessage> {
      const message = ssz.izar.PayloadAttestationMessage.defaultValue();
      message.validatorIndex = validatorIndex;
      message.data.slot = slot;
      message.data.beaconBlockRoot = Buffer.alloc(32, 0xd1);
      message.data.payloadPresent = true;
      message.signature = await sign(10, getPayloadAttestationDataSigningRoot(chain.config, message.data));
      return message;
    }

    it("accepts a message signed with the member's leanXMSS key", async () => {
      const chain = getChain();
      await expect(validateGossipPayloadAttestationMessage(chain, await getMessage(chain, 10))).resolves.toMatchObject({
        validatorCommitteeIndices: [3, 7],
      });
    });

    it("rejects a message signed by another key", async () => {
      const chain = getChain();
      const message = await getMessage(chain, 10);
      message.signature = (await getMessage(chain, 10)).signature.slice();
      message.data.payloadPresent = false;
      await expectRejectedWithLodestarError(
        validateGossipPayloadAttestationMessage(chain, message),
        PayloadAttestationErrorCode.INVALID_SIGNATURE
      );
    });

    it("rejects a message for a slot before the upgrade", async () => {
      const chain = getChain(4);
      await expectRejectedWithLodestarError(
        validateGossipPayloadAttestationMessage(chain, await getMessage(chain, 10)),
        PayloadAttestationErrorCode.PRE_IZAR_SLOT
      );
    });
  });

  describe("execution payload envelope import", () => {
    const slot = computeStartSlotAtEpoch(3) + 1;
    const config = getIzarConfig();
    const bls = {verifySignatureSets: async () => true} as Partial<IBlsVerifier> as IBlsVerifier;

    async function getEnvelope(builderIndex: number): Promise<izar.SignedExecutionPayloadEnvelope> {
      const envelope = ssz.izar.SignedExecutionPayloadEnvelope.defaultValue();
      envelope.message.payload.slotNumber = slot;
      envelope.message.builderIndex = builderIndex;
      envelope.signature = await sign(10, getExecutionPayloadEnvelopeSigningRoot(config, envelope.message));
      return envelope;
    }

    function getState(builderPubkey: Uint8Array): IBeaconStateViewGloas {
      return {
        forkName: ForkName.izar,
        getBuilder: () => ({...ssz.izar.Builder.defaultValue(), pubkey: builderPubkey}),
      } as Partial<IBeaconStateViewGloas> as IBeaconStateViewGloas;
    }

    it("verifies the leanXMSS signature of a self-building proposer and of a builder", async () => {
      const publicKey = keys.get(10)?.publicKey() ?? new Uint8Array();
      const selfBuild = await getEnvelope(BUILDER_INDEX_SELF_BUILD);
      const state = getState(new Uint8Array(XMSS_PUBKEY_SIZE));
      expect(await verifyExecutionPayloadEnvelopeSignature(config, state, selfBuild, 10, bls, pubkeyCache)).toBe(true);
      expect(await verifyExecutionPayloadEnvelopeSignature(config, state, selfBuild, 11, bls, pubkeyCache)).toBe(false);

      const built = await getEnvelope(0);
      expect(
        await verifyExecutionPayloadEnvelopeSignature(config, getState(publicKey), built, 11, bls, pubkeyCache)
      ).toBe(true);
      expect(await verifyExecutionPayloadEnvelopeSignature(config, state, built, 10, bls, pubkeyCache)).toBe(false);
    });
  });
});
