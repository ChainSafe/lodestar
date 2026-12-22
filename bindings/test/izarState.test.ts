import {BitArray} from "@chainsafe/ssz";
import {
  ATTESTING_SET_EPOCHS,
  BUILDER_INDEX_SELF_BUILD,
  DOMAIN_BEACON_ATTESTER,
  MAX_COMMITTEES_PER_SLOT,
} from "@lodestar/params";
import {
  computeDomain,
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
} from "@lodestar/state-transition";
import {type izar, ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import bindings, {type AttestationSignatureStats, VrfTree, XMSS_MESSAGE_SIZE, XmssSecretKey} from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {createGloasState, gloasConfig} from "./gloasFixture.js";

const izarConfig = {...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0};

function createIzarState() {
  const gloas = createGloasState();
  const value = ssz.izar.BeaconState.defaultValue();
  const fields = value as unknown as Record<string, unknown>;
  const gloasFields = gloas as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "validators" && key !== "builders" && key !== "ptcWindow" && key in gloasFields) {
      fields[key] = gloasFields[key];
    }
  }
  value.fork = {
    currentVersion: gloasConfig.IZAR_FORK_VERSION,
    epoch: 0,
    previousVersion: gloasConfig.HEZE_FORK_VERSION,
  };
  value.builders = gloas.builders.map((builder, i) => ({
    ...builder,
    pubkey: new Uint8Array(ssz.izar.Builder.fields.pubkey.lengthBytes).fill(0x80 + i),
  }));
  value.validators = gloas.validators.map(({pubkey: _pubkey, withdrawalCredentials, ...validator}, i) => ({
    ...validator,
    executionAddress: withdrawalCredentials.slice(12),
    maxEffectiveBalance: validator.effectiveBalance,
    pubkey: new Uint8Array(ssz.izar.Validator.fields.pubkey.lengthBytes).fill(i + 1),
    version: 0,
    vrfRoot: new Uint8Array(ssz.izar.Validator.fields.vrfRoot.lengthBytes),
  }));
  const indices = value.validators.map((_, i) => i);
  const epoch = computeEpochAtSlot(value.slot);
  for (let setEpoch = epoch - 1; setEpoch < epoch - 1 + ATTESTING_SET_EPOCHS; setEpoch++) {
    value.attestingSets[setEpoch % ATTESTING_SET_EPOCHS] = {
      core: indices,
      epoch: setEpoch,
      orbit: [],
      orbitCandidateCount: 0,
    };
  }
  return value;
}

describe("Izar native state view", () => {
  it("preserves SSZ bytes and roots", () => {
    const value = createIzarState();
    const bytes = ssz.izar.BeaconState.serialize(value);
    pubkeyCache.ensureCapacity(value.validators.length);
    const config = new bindings.BeaconConfig(izarConfig, value.genesisValidatorsRoot);
    const state = bindings.BeaconStateView.createFromBytes(bytes, config);
    try {
      expect(state.forkName).toBe("izar");
      expect(state.forkSeq).toBe(9);
      expect(Buffer.compare(state.serialize(), bytes)).toBe(0);
      expect(state.hashTreeRoot()).toEqual(ssz.izar.BeaconState.hashTreeRoot(value));
      expect(state.getAllValidators()).toEqual(value.validators);
      expect(state.getValidator(1)).toEqual(value.validators[1]);
      expect(state.getBuilder(0)).toEqual(value.builders[0]);

      const xmssPubkey = value.validators[1].pubkey;
      expect(pubkeyCache.getXmssPubkey(1)).toEqual(xmssPubkey);
      expect(pubkeyCache.getIndex(new Uint8Array([...new Uint8Array(8), ...xmssPubkey]))).toBe(1);
    } finally {
      state.release();
    }
  });

  it("filters attestation rewards by the XMSS public key of a validator in this state", () => {
    const toHex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
    const padded = (xmssPubkey: Uint8Array): string => toHex(new Uint8Array([...new Uint8Array(8), ...xmssPubkey]));
    const indices = (rewards: {totalRewards: {validatorIndex: number}[]}): number[] =>
      rewards.totalRewards.map(({validatorIndex}) => validatorIndex);

    // A pre-Izar state leaves the BLS keys of its validators in the shared cache
    const gloas = createGloasState();
    const gloasState = bindings.BeaconStateView.createFromBytes(
      ssz.gloas.BeaconState.serialize(gloas),
      new bindings.BeaconConfig(gloasConfig, gloas.genesisValidatorsRoot)
    );
    gloasState.release();

    // Another branch upgraded with another XMSS key for validator 1
    const otherBranch = createIzarState();
    otherBranch.validators[1].pubkey = new Uint8Array(otherBranch.validators[1].pubkey.length).fill(0x42);
    const value = createIzarState();
    pubkeyCache.ensureCapacity(value.validators.length);
    const config = new bindings.BeaconConfig(izarConfig, value.genesisValidatorsRoot);
    const state = bindings.BeaconStateView.createFromBytes(ssz.izar.BeaconState.serialize(value), config);
    bindings.BeaconStateView.createFromBytes(ssz.izar.BeaconState.serialize(otherBranch), config).release();
    try {
      expect(indices(state.computeAttestationsRewards([padded(value.validators[1].pubkey)]))).toEqual([1]);
      expect(indices(state.computeAttestationsRewards([1, padded(value.validators[1].pubkey)]))).toEqual([1]);
      expect(indices(state.computeAttestationsRewards([padded(new Uint8Array(40).fill(0x77))]))).toEqual([]);
      expect(indices(state.computeAttestationsRewards([padded(otherBranch.validators[1].pubkey)]))).toEqual([]);
      // From Izar a BLS public key names no validator
      expect(indices(state.computeAttestationsRewards([toHex(gloas.validators[1].pubkey)]))).toEqual([]);
    } finally {
      state.release();
    }
  });

  it("reports the attestation rewards the epoch transition applies to the core and the orbit", () => {
    const value = createIzarState();
    const epoch = computeEpochAtSlot(value.slot);
    // Each slot of the epoch after next needs a committee member for its payload timeliness committee
    const validatorCount = 64;
    value.validators = Array.from({length: validatorCount}, (_, i) => ({
      ...value.validators[0],
      pubkey: new Uint8Array(ssz.izar.Validator.fields.pubkey.lengthBytes).fill(i + 1),
    }));
    value.balances = value.validators.map(() => 32_000_000_000);
    value.currentEpochParticipation = value.validators.map(() => 0);
    value.inactivityScores = value.validators.map(() => 1000);
    const indices = value.validators.map((_, i) => i);
    for (let setEpoch = epoch; setEpoch < epoch - 1 + ATTESTING_SET_EPOCHS; setEpoch++) {
      value.attestingSets[setEpoch % ATTESTING_SET_EPOCHS] = {
        core: indices,
        epoch: setEpoch,
        orbit: [],
        orbitCandidateCount: 0,
      };
    }
    // 0-59 the core, 60-62 the orbit drawn from 4 candidates, 63 outside the attesting set
    value.attestingSets[(epoch - 1) % ATTESTING_SET_EPOCHS] = {
      core: indices.slice(0, 60),
      epoch: epoch - 1,
      orbit: [60, 61, 62],
      orbitCandidateCount: 4,
    };
    value.previousEpochParticipation = value.validators.map(() => 0b111);
    for (const index of [0, 62]) value.previousEpochParticipation[index] = 0;
    for (const index of [1, 61]) value.previousEpochParticipation[index] = 0b011;
    value.validators[2].slashed = true;
    pubkeyCache.ensureCapacity(validatorCount);
    const config = new bindings.BeaconConfig(izarConfig, value.genesisValidatorsRoot);
    const state = bindings.BeaconStateView.createFromBytes(ssz.izar.BeaconState.serialize(value), config);
    try {
      const {idealRewards, totalRewards} = state.computeAttestationsRewards();
      const next = state.processSlots(computeStartSlotAtEpoch(epoch + 1), {dontTransferCache: true});
      const before = state.getAllBalances();
      const after = next.getAllBalances();
      next.release();
      expect(
        totalRewards.map(({validatorIndex, head, target, source, inactivity}) => [
          validatorIndex,
          head + target + source + inactivity,
        ])
      ).toEqual(indices.slice(0, 63).map((i) => [i, after[i] - before[i]]));
      expect(after[63]).toBe(before[63]);

      // Amounts of the pyspec. The ideal rewards are those of the core, the flag rewards and
      // penalties of the orbit are scaled by its 4 candidates over its 3 members
      expect(idealRewards[32]).toMatchObject({head: 308787, source: 319435, target: 553688});
      expect(totalRewards[3]).toMatchObject({head: 308787, inactivity: 0, source: 319435, target: 553688});
      expect(totalRewards[60]).toMatchObject({head: 411716, inactivity: 0, source: 425913, target: 738250});
      expect(totalRewards[62]).toMatchObject({head: 0, inactivity: -471115, source: -447209, target: -775164});
    } finally {
      state.release();
    }
  });

  it("reports the XMSS verification of attestation signatures in stateTransition", async () => {
    const value = createIzarState();
    const blockSlot = value.slot + 1;
    const vrfTree = VrfTree.fromSeed(new Uint8Array(32).fill(7), blockSlot, blockSlot);
    const keys = await Promise.all(
      value.validators.map((_, i) => XmssSecretKey.generate(new Uint8Array(32).fill(i + 1), 0, 0))
    );
    for (const [i, validator] of value.validators.entries()) {
      validator.pubkey = keys[i].publicKey();
      validator.vrfRoot = vrfTree.root();
    }
    pubkeyCache.ensureCapacity(value.validators.length);
    const config = new bindings.BeaconConfig(izarConfig, value.genesisValidatorsRoot);
    const state = bindings.BeaconStateView.createFromBytes(ssz.izar.BeaconState.serialize(value), config);
    const advanced = state.processSlots(blockSlot, {dontTransferCache: true});
    const posts: InstanceType<typeof bindings.BeaconStateView>[] = [];
    try {
      const epoch = computeEpochAtSlot(blockSlot);
      const parentRoot = ssz.phase0.BeaconBlockHeader.hashTreeRoot(advanced.latestBlockHeader);
      const domain = computeDomain(DOMAIN_BEACON_ATTESTER, izarConfig.IZAR_FORK_VERSION, value.genesisValidatorsRoot);
      const attestations: izar.Attestation[] = [];
      for (let slot = computeStartSlotAtEpoch(epoch); slot < blockSlot; slot++) {
        const committee = advanced.getBeaconCommittee(slot, 0);
        if (committee.length === 0) continue;
        const data = {
          beaconBlockRoot: advanced.getBlockRootAtSlot(slot),
          index: 0,
          slot,
          source: advanced.currentJustifiedCheckpoint,
          target: {epoch, root: advanced.getBlockRootAtSlot(computeStartSlotAtEpoch(epoch))},
        };
        const message = new Uint8Array(XMSS_MESSAGE_SIZE);
        message.set(computeSigningRoot(ssz.phase0.AttestationData, data, domain));
        attestations.push({
          aggregationBits: BitArray.fromBoolArray(Array.from(committee, () => true)),
          committeeBits: BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT, 0),
          data,
          signature: Array.from(committee)
            .sort((a, b) => a - b)
            .map((index) => keys[index].signSync(message, 0)),
        });
      }
      const signatureCount = attestations.reduce((count, attestation) => count + attestation.signature.length, 0);
      expect(signatureCount).toBeGreaterThanOrEqual(2);

      const block = ssz.izar.SignedBeaconBlock.defaultValue();
      block.message.slot = blockSlot;
      block.message.proposerIndex = advanced.getBeaconProposer(blockSlot);
      block.message.parentRoot = parentRoot;
      block.message.body.randaoReveal = vrfTree.proof(blockSlot);
      block.message.body.attestations = attestations;
      const bid = block.message.body.signedExecutionPayloadBid.message;
      bid.parentBlockHash = advanced.latestBlockHash;
      bid.parentBlockRoot = parentRoot;
      bid.blockHash = new Uint8Array(32).fill(4);
      bid.prevRandao = advanced.getRandaoMix(epoch);
      bid.builderIndex = BUILDER_INDEX_SELF_BUILD;
      bid.slot = blockSlot;
      const options = {verifyProposer: false, verifySignatures: true, verifyStateRoot: false};
      const transition = (stats?: AttestationSignatureStats) => {
        const bytes = ssz.izar.SignedBeaconBlock.serialize(block);
        return state.stateTransition(bytes, false, {...options, attestationSignatureStats: stats});
      };

      const stats: AttestationSignatureStats = {
        finished: null,
        freshVerifications: 0,
        inputSignatures: 0,
        started: null,
      };
      const before = {monotonicNs: process.hrtime.bigint(), wallNs: BigInt(Date.now()) * 1_000_000n};
      posts.push(transition(stats));
      const after = {monotonicNs: process.hrtime.bigint(), wallNs: BigInt(Date.now() + 1) * 1_000_000n};
      posts.push(transition());
      expect(posts[0].hashTreeRoot()).toEqual(posts[1].hashTreeRoot());

      expect(stats).toEqual({
        finished: {monotonicNs: expect.any(BigInt), wallNs: expect.any(BigInt)},
        freshVerifications: signatureCount,
        inputSignatures: signatureCount,
        started: {monotonicNs: expect.any(BigInt), wallNs: expect.any(BigInt)},
      });
      const {started, finished} = stats;
      if (started === null || finished === null) throw Error("No clock readings");
      expect(before.monotonicNs <= started.monotonicNs && started.monotonicNs < finished.monotonicNs).toBe(true);
      expect(finished.monotonicNs <= after.monotonicNs).toBe(true);
      expect(before.wallNs <= started.wallNs && finished.wallNs <= after.wallNs).toBe(true);

      const invalid = attestations[0].signature[0];
      invalid[invalid.length - 1] ^= 1;
      expect(() => transition(stats)).toThrowError(expect.objectContaining({code: "InvalidSignature"}));
      expect(stats).toMatchObject({freshVerifications: 1, inputSignatures: signatureCount});
      expect(stats.finished).not.toBeNull();

      expect(() =>
        state.stateTransition(ssz.izar.SignedBeaconBlock.serialize(block), false, {
          ...options,
          attestationSignatureStats: null as unknown as AttestationSignatureStats,
        })
      ).toThrowError(expect.objectContaining({code: "InvalidAttestationSignatureStats"}));
    } finally {
      for (const post of posts) post.release();
      advanced.release();
      state.release();
    }
  }, 60_000);
});
