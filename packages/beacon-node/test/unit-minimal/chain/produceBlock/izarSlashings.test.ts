import {describe, expect, it} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {IForkChoice} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {VrfTree} from "@lodestar/native/vrf";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {
  ATTESTING_SET_EPOCHS,
  BUILDER_INDEX_SELF_BUILD,
  DOMAIN_BEACON_PROPOSER,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_ATTESTATIONS_IZAR,
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_ATTESTER_SLASHINGS_IZAR,
  MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
  MAX_EFFECTIVE_BALANCE,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  ExecutionPayloadStatus,
  IBeaconStateView,
  IBeaconStateViewGloas,
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
  createBeaconStateView,
} from "@lodestar/state-transition";
import {AttesterSlashing, Root, Slot, ValidatorIndex, izar, phase0, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BeaconChain} from "../../../../src/chain/chain.js";
import {IBeaconChain} from "../../../../src/chain/interface.js";
import {IzarAttestationPool, OpPool} from "../../../../src/chain/opPools/index.js";
import {
  getAttesterSlashingSignatureDomains,
  getProposerSlashingSignatureDomain,
  getSlashableXmssPubkeys,
} from "../../../../src/chain/opPools/utils.js";
import {defaultChainOptions} from "../../../../src/chain/options.js";
import {
  BlockAttributes,
  BlockType,
  produceCommonBlockBody,
} from "../../../../src/chain/produceBlock/produceBlockBody.js";
import {getAttestationDataSigningRoot} from "../../../../src/chain/validation/attestation.js";
import {validateGossipAttesterSlashing} from "../../../../src/chain/validation/attesterSlashing.js";
import {validateGossipProposerSlashing} from "../../../../src/chain/validation/proposerSlashing.js";
import {xmssMessage} from "../../../../src/chain/xmss.js";
import {ClockStatic} from "../../../utils/clock.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

const izarForkEpoch = 1;
const izarSlot = computeStartSlotAtEpoch(izarForkEpoch);

function getConfig(izarForkEpoch: number) {
  return createBeaconConfig(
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
      IZAR_FORK_EPOCH: izarForkEpoch,
      ATTESTER_SLASHINGS_DISABLED_EPOCH: 0,
    },
    Buffer.alloc(32)
  );
}

function range(from: number, to: number): number[] {
  return Array.from({length: to - from}, (_, i) => from + i);
}

function getSignatureCount(attesterSlashings: izar.AttesterSlashing[]): number {
  return attesterSlashings.reduce(
    (count, {attestation1, attestation2}) => count + attestation1.signature.length + attestation2.signature.length,
    0
  );
}

describe("selection of the slashings of an Izar block", () => {
  const config = getConfig(izarForkEpoch);

  /** `otherKeys` are validators with another key than in the state that the slashings were verified with */
  function getState(slashed: ValidatorIndex[] = [], otherKeys: ValidatorIndex[] = []): IBeaconStateView {
    return {
      forkName: ForkName.izar,
      slot: izarSlot,
      validatorCount: 1000,
      finalizedCheckpoint: {epoch: 0, root: Buffer.alloc(32)},
      getValidator: (index: ValidatorIndex): phase0.Validator => ({
        ...ssz.phase0.Validator.defaultValue(),
        pubkey: Buffer.alloc(48, otherKeys.includes(index) ? 0xff : index),
        slashed: slashed.includes(index),
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      }),
    } as Partial<IBeaconStateView> as IBeaconStateView;
  }

  /** The signature of an attester in the attestation `attestation` of a slashing */
  function getSignature(attestation: number, index: ValidatorIndex): Uint8Array {
    return Uint8Array.from([attestation, index]);
  }

  function getAttesterSlashing(indices1: ValidatorIndex[], indices2: ValidatorIndex[]): izar.AttesterSlashing {
    const slashing = ssz.izar.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = indices1;
    slashing.attestation1.signature = indices1.map((index) => getSignature(1, index));
    slashing.attestation2.attestingIndices = indices2;
    slashing.attestation2.signature = indices2.map((index) => getSignature(2, index));
    slashing.attestation2.data.beaconBlockRoot = Buffer.alloc(32, 1);
    return slashing;
  }

  function insertAttesterSlashing(pool: OpPool, slashing: AttesterSlashing | izar.AttesterSlashing): void {
    pool.insertAttesterSlashing(
      ForkName.izar,
      slashing as unknown as AttesterSlashing,
      {
        domains: getAttesterSlashingSignatureDomains(config, izarSlot, slashing),
        xmssPubkeys: getSlashableXmssPubkeys(getState(), slashing.attestation2.attestingIndices),
      },
      // The signatures of these slashings are too short to be hashed
      Uint8Array.from({length: 32}, () => pool.attesterSlashingsSize)
    );
  }

  function insertProposerSlashing(pool: OpPool, slashing: phase0.ProposerSlashing, index: ValidatorIndex): void {
    slashing.signedHeader1.message.proposerIndex = index;
    slashing.signedHeader2.message.proposerIndex = index;
    pool.insertProposerSlashing(slashing, {
      domains: [getProposerSlashingSignatureDomain(config, izarSlot, slashing)],
      xmssPubkeys: getSlashableXmssPubkeys(getState(), [index]),
    });
  }

  function select(pool: OpPool, state: IBeaconStateView): [izar.AttesterSlashing[], phase0.ProposerSlashing[]] {
    const [attesterSlashings, proposerSlashings, voluntaryExits, blsToExecutionChanges] = pool.getSlashingsAndExits(
      state,
      BlockType.Full,
      null
    );
    expect(voluntaryExits).toEqual([]);
    expect(blsToExecutionChanges).toEqual([]);
    return [attesterSlashings as unknown as izar.AttesterSlashing[], proposerSlashings];
  }

  it("keeps the shared indices that no other slashing covers, with their signatures", () => {
    const pool = new OpPool(config);
    insertProposerSlashing(pool, ssz.izar.ProposerSlashing.defaultValue(), 4);
    insertAttesterSlashing(pool, getAttesterSlashing([1, 2, 3, 4, 5, 7], [2, 3, 4, 5, 6, 7]));
    insertAttesterSlashing(pool, getAttesterSlashing([5, 7], [5, 7]));
    insertAttesterSlashing(pool, getAttesterSlashing([7, 8], [7, 8, 9]));
    // Izar blocks have no voluntary exits
    pool.insertVoluntaryExit(ssz.phase0.SignedVoluntaryExit.defaultValue());

    // Validator 3 is slashed already
    const [attesterSlashings, proposerSlashings] = select(pool, getState([3]));
    expect(proposerSlashings.map(({signedHeader1}) => signedHeader1.message.proposerIndex)).toEqual([4]);
    expect(attesterSlashings).toEqual([getAttesterSlashing([2, 5, 7], [2, 5, 7]), getAttesterSlashing([8], [8])]);
  });

  it("splits a slashing at the signature limit and leaves the rest to a later block", () => {
    const maxIndices = MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK / 2;
    const first = range(0, maxIndices - 5);
    const second = range(maxIndices - 5, 2 * maxIndices - 5);
    const pool = new OpPool(config);
    insertAttesterSlashing(pool, getAttesterSlashing(first, first));
    insertAttesterSlashing(pool, getAttesterSlashing(second, second));

    const [attesterSlashings] = select(pool, getState());
    expect(attesterSlashings).toEqual([
      getAttesterSlashing(first, first),
      getAttesterSlashing(second.slice(0, 5), second.slice(0, 5)),
    ]);
    expect(getSignatureCount(attesterSlashings)).toBe(MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK);

    const [later] = select(pool, getState([...first, ...second.slice(0, 5)]));
    expect(later).toEqual([getAttesterSlashing(second.slice(5), second.slice(5))]);
  });

  it("fills a block with slashings of one validator each", () => {
    const pool = new OpPool(config);
    for (const index of range(0, MAX_ATTESTER_SLASHINGS_IZAR + 1)) {
      insertAttesterSlashing(pool, getAttesterSlashing([index], [index]));
    }
    expect(select(pool, getState())[0]).toHaveLength(MAX_ATTESTER_SLASHINGS_IZAR);
  });

  it("leaves out validators that have another key or do not exist on the branch of the block", () => {
    const pool = new OpPool(config);
    insertProposerSlashing(pool, ssz.izar.ProposerSlashing.defaultValue(), 4);
    insertAttesterSlashing(pool, getAttesterSlashing([1, 2, 3], [1, 2, 3]));
    insertAttesterSlashing(pool, getAttesterSlashing([5], [5]));

    const otherBranch = {...getState([], [1, 4]), validatorCount: 3};
    const headBlock = ssz.izar.SignedBeaconBlock.defaultValue();
    headBlock.message.slot = izarSlot;
    pool.pruneAll(headBlock, otherBranch, null);
    expect(select(pool, otherBranch)).toEqual([[getAttesterSlashing([2], [2])], []]);

    const [attesterSlashings, proposerSlashings] = select(pool, getState());
    expect(attesterSlashings).toEqual([getAttesterSlashing([1, 2, 3], [1, 2, 3]), getAttesterSlashing([5], [5])]);
    expect(proposerSlashings).toHaveLength(1);
  });

  it("does not select slashings with BLS signatures from before the upgrade", () => {
    const blsSlashing = ssz.electra.AttesterSlashing.defaultValue();
    blsSlashing.attestation1.attestingIndices = [1];
    blsSlashing.attestation2.attestingIndices = [1];
    const xmssSlashing = getAttesterSlashing([1, 2], [1, 2]);
    // The signature domain of messages from before the upgrade does not change with it
    expect(getAttesterSlashingSignatureDomains(config, izarSlot - 1, blsSlashing)).toEqual(
      getAttesterSlashingSignatureDomains(config, izarSlot, blsSlashing)
    );

    const pool = new OpPool(config, false);
    insertProposerSlashing(pool, ssz.phase0.ProposerSlashing.defaultValue(), 2);
    insertAttesterSlashing(pool, blsSlashing);
    insertAttesterSlashing(pool, xmssSlashing);
    expect(select(pool, getState())).toEqual([[xmssSlashing], []]);
    expect(pool.getAllProposerSlashings()).toEqual([]);
    expect(pool.getAllAttesterSlashings()).toEqual([xmssSlashing]);
  });
});

describe("Izar block with pooled slashings", () => {
  const config = getConfig(0);
  // One attestation for each slot of the first two epochs, with more signatures than a block can include
  const blockSlot = 2 * SLOTS_PER_EPOCH - 1;
  const epoch = computeEpochAtSlot(blockSlot);
  const attestationSlots = range(Math.max(0, blockSlot - MAX_ATTESTATIONS_IZAR), blockSlot);
  const attestersPerSlot = Math.floor(MAX_ATTESTATION_SIGNATURES_PER_BLOCK / attestationSlots.length) + 1;
  const validatorCount = attestersPerSlot * SLOTS_PER_EPOCH;
  // A validator signs an attestation for each epoch, a proposer slashing, an attester slashing and a block
  const leaves = {attestation: 0, proposerSlashing: 2, attesterSlashing: 4, block: 6};

  async function getFixture() {
    const keys = await Promise.all(
      range(0, validatorCount).map((i) => XmssSecretKey.generate(new Uint8Array(32).fill(i), 0, 7))
    );
    const vrfTree = await VrfTree.build(new Uint8Array(32).fill(7), blockSlot, blockSlot);
    const sign = (index: ValidatorIndex, signingRoot: Root, leaf: number): Promise<Uint8Array> =>
      keys[index].sign(xmssMessage(signingRoot), leaf);

    const value = ssz.izar.BeaconState.defaultValue();
    value.slot = blockSlot - 1;
    value.fork = {previousVersion: config.HEZE_FORK_VERSION, currentVersion: config.IZAR_FORK_VERSION, epoch: 0};
    value.latestBlockHeader.slot = value.slot;
    value.latestExecutionPayloadBid.slot = value.slot;
    // Differs from the latest block hash: the payload of the parent was not revealed
    value.latestExecutionPayloadBid.blockHash = new Uint8Array(32).fill(1);
    value.validators = keys.map((key) => ({
      ...ssz.izar.Validator.defaultValue(),
      pubkey: key.publicKey(),
      vrfRoot: vrfTree.root(),
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      maxEffectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    }));
    value.balances = keys.map(() => MAX_EFFECTIVE_BALANCE);
    value.inactivityScores = keys.map(() => 0);
    value.previousEpochParticipation = keys.map(() => 0);
    value.currentEpochParticipation = keys.map(() => 0);
    value.attestingSets = range(0, ATTESTING_SET_EPOCHS).map((epoch) => ({
      epoch,
      core: range(0, validatorCount),
      orbit: [],
      orbitCandidateCount: 0,
    }));
    pubkeyCache.ensureCapacity(validatorCount);
    const state = createBeaconStateView({
      nativeStateTransition: true,
      config,
      stateBytes: ssz.izar.BeaconState.serialize(value),
    }).processSlots(blockSlot, {dontTransferCache: true}) as IBeaconStateViewGloas;

    const izarAttestationPool = new IzarAttestationPool();
    const opPool = new OpPool(config);
    const chain = {
      config,
      opts: {...defaultChainOptions},
      clock: new ClockStatic(blockSlot),
      forkChoice: {} as IForkChoice,
      pubkeyCache,
      opPool,
      izarAttestationPool,
      metrics: null,
      getHeadState: () => state,
    } as Partial<IBeaconChain> as BeaconChain;

    async function addAttestations(slot: Slot): Promise<void> {
      const targetEpoch = computeEpochAtSlot(slot);
      const data: phase0.AttestationData = {
        slot,
        index: 0,
        beaconBlockRoot: state.getBlockRootAtSlot(slot),
        source: state.currentJustifiedCheckpoint,
        target: {epoch: targetEpoch, root: state.getBlockRootAtSlot(computeStartSlotAtEpoch(targetEpoch))},
      };
      const dataRoot = toRootHex(ssz.phase0.AttestationData.hashTreeRoot(data));
      const signingRoot = getAttestationDataSigningRoot(config, data);
      const committees = state.getShufflingAtEpoch(targetEpoch).committees[slot % SLOTS_PER_EPOCH];
      for (const [committeeIndex, committee] of committees.entries()) {
        for (const attesterIndex of committee) {
          const signature = await sign(attesterIndex, signingRoot, leaves.attestation + targetEpoch);
          izarAttestationPool.add({committeeIndex, attesterIndex, data, signature}, dataRoot);
        }
      }
    }

    async function addProposerSlashing(proposerIndex: ValidatorIndex): Promise<void> {
      const slashing = ssz.izar.ProposerSlashing.defaultValue();
      slashing.signedHeader2.message.stateRoot = Buffer.alloc(32, 1);
      for (const [i, signedHeader] of [slashing.signedHeader1, slashing.signedHeader2].entries()) {
        signedHeader.message.slot = BigInt(blockSlot - 1);
        signedHeader.message.proposerIndex = proposerIndex;
        const domain = config.getDomain(blockSlot, DOMAIN_BEACON_PROPOSER, blockSlot - 1);
        const signingRoot = computeSigningRoot(ssz.phase0.BeaconBlockHeaderBigint, signedHeader.message, domain);
        signedHeader.signature = await sign(proposerIndex, signingRoot, leaves.proposerSlashing + i);
      }
      opPool.insertProposerSlashing(slashing, await validateGossipProposerSlashing(chain, slashing));
    }

    /** Both attestations are double votes of `sharedIndices`, the first one also has votes of `otherIndices` */
    async function addAttesterSlashing(sharedIndices: ValidatorIndex[], otherIndices: ValidatorIndex[]) {
      const slashing = ssz.izar.AttesterSlashing.defaultValue();
      slashing.attestation1.attestingIndices = [...sharedIndices, ...otherIndices].sort((a, b) => a - b);
      slashing.attestation2.attestingIndices = sharedIndices;
      slashing.attestation2.data.beaconBlockRoot = Buffer.alloc(32, 1);
      const domains = getAttesterSlashingSignatureDomains(config, blockSlot, slashing);
      for (const [i, attestation] of [slashing.attestation1, slashing.attestation2].entries()) {
        const signingRoot = computeSigningRoot(ssz.phase0.AttestationDataBigint, attestation.data, domains[i]);
        for (const index of attestation.attestingIndices) {
          attestation.signature.push(await sign(index, signingRoot, leaves.attesterSlashing + i));
        }
      }
      const verifiedDomains = await validateGossipAttesterSlashing(chain, slashing);
      opPool.insertAttesterSlashing(ForkName.izar, slashing as unknown as AttesterSlashing, verifiedDomains);
    }

    async function produceBody(): Promise<izar.BeaconBlockBody> {
      const attributes: BlockAttributes = {
        slot: blockSlot,
        parentBlock: generateProtoBlock({slot: blockSlot - 1}),
        parentState: state,
        parentStateWithPayload: state,
        graffiti: Buffer.alloc(32),
        randaoReveal: ssz.izar.VRFProof.serialize(vrfTree.proof(blockSlot)),
      };
      const commonBody = await produceCommonBlockBody.call(chain, BlockType.Full, attributes);
      return {...ssz.izar.BeaconBlockBody.defaultValue(), ...(commonBody as unknown as Partial<izar.BeaconBlockBody>)};
    }

    /** Builds and signs the block of `body` and runs the state transition with every check */
    async function applyBlock(body: izar.BeaconBlockBody): Promise<{block: izar.BeaconBlock; post: IBeaconStateView}> {
      const parentRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(state.latestBlockHeader);
      const bid = body.signedExecutionPayloadBid.message;
      bid.slot = blockSlot;
      bid.builderIndex = BUILDER_INDEX_SELF_BUILD;
      bid.parentBlockRoot = parentRoot;
      bid.parentBlockHash = state.latestBlockHash;
      bid.blockHash = new Uint8Array(32).fill(2);
      bid.prevRandao = state.getRandaoMix(epoch);
      const block = ssz.izar.SignedBeaconBlock.defaultValue();
      const proposerIndex = state.getBeaconProposer(blockSlot);
      block.message = {slot: blockSlot, proposerIndex, parentRoot, stateRoot: block.message.stateRoot, body};
      block.message.stateRoot = state.computeNewStateRoot({block}, {}).newStateRoot;
      const domain = config.getDomain(blockSlot, DOMAIN_BEACON_PROPOSER, blockSlot);
      block.signature = await sign(
        proposerIndex,
        computeSigningRoot(ssz.izar.BeaconBlock, block.message, domain),
        leaves.block
      );
      const post = state.stateTransition(
        {block},
        {
          executionPayloadStatus: ExecutionPayloadStatus.valid,
          dataAvailabilityStatus: DataAvailabilityStatus.Available,
          verifyStateRoot: true,
          verifyProposer: true,
          verifySignatures: true,
          dontTransferCache: true,
        },
        {}
      );
      return {block: block.message, post};
    }

    return {chain, state, addAttestations, addProposerSlashing, addAttesterSlashing, produceBody, applyBlock};
  }

  it("slashes the validators and leaves the other signatures to a full attestation pool", async () => {
    const {chain, state, addAttestations, addProposerSlashing, addAttesterSlashing, produceBody, applyBlock} =
      await getFixture();
    for (const slot of attestationSlots) {
      await addAttestations(slot);
    }
    const getAttestationSignatureCount = (body: izar.BeaconBlockBody): number =>
      body.attestations.reduce((count, {signature}) => count + signature.length, 0);
    expect(getAttestationSignatureCount(await produceBody())).toBe(MAX_ATTESTATION_SIGNATURES_PER_BLOCK);

    // The first attester slashing names the proposer of the block and the validator of the proposer slashing. Without that
    // validator and those named twice, the attester slashings have one validator more than a block can include
    const maxIndices = MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK / 2;
    expect(state.getBeaconProposer(blockSlot)).toBe(0);
    await addProposerSlashing(3);
    await addAttesterSlashing(range(0, maxIndices - 2), [maxIndices + 5]);
    await addAttesterSlashing(range(maxIndices - 4, maxIndices + 2), []);

    const body = await produceBody();
    expect(body.proposerSlashings).toHaveLength(1);
    expect(body.attesterSlashings).toHaveLength(2);
    expect(getSignatureCount(body.attesterSlashings)).toBe(MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK);
    expect(getAttestationSignatureCount(body)).toBe(
      MAX_ATTESTATION_SIGNATURES_PER_BLOCK - MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK
    );

    const {post} = await applyBlock(body);
    const slashed = range(0, validatorCount).filter((index) => post.getValidator(index).slashed);
    expect(slashed).toEqual(range(0, maxIndices + 1));

    chain.opts.disableProposerSlashings = true;
    expect((await produceBody()).proposerSlashings).toHaveLength(0);
  }, 60_000);

  it("computes the rewards of the block", async () => {
    const {state, addAttestations, addProposerSlashing, produceBody, applyBlock} = await getFixture();
    await addAttestations(blockSlot - 1);
    await addProposerSlashing(3);
    const {block, post} = await applyBlock(await produceBody());

    const chain = {config, regen: {getPreStateSync: () => state, getStateSync: () => null}} as unknown as BeaconChain;
    const rewards = await BeaconChain.prototype.getBlockRewards.call(chain, block);

    expect(rewards.attestations).toBeGreaterThan(0);
    expect(rewards.proposerSlashings).toBeGreaterThan(0);
    expect(rewards).toEqual({
      proposerIndex: block.proposerIndex,
      total: post.getBalance(block.proposerIndex) - state.getBalance(block.proposerIndex),
      attestations: rewards.attestations,
      syncAggregate: 0,
      proposerSlashings: rewards.proposerSlashings,
      attesterSlashings: 0,
    });
    expect(rewards.total).toBe(rewards.attestations + rewards.proposerSlashings);
  }, 60_000);
});
