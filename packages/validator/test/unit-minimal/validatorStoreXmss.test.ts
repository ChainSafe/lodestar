import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeAll, beforeEach, describe, expect, it} from "vitest";
import {routes} from "@lodestar/api";
import {ChainConfig, createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {LevelDbController} from "@lodestar/db/controller/level";
import {SecretKey} from "@lodestar/native/blst";
import {VrfTree, vrfVerify} from "@lodestar/native/vrf";
import {XmssSecretKey, xmssVerify} from "@lodestar/native/xmss";
import {
  DOMAIN_AGGREGATE_AND_PROOF,
  DOMAIN_BEACON_ATTESTER,
  DOMAIN_BEACON_PROPOSER,
  DOMAIN_PTC_ATTESTER,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {computeProofChunksRoot, computeSigningRoot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {izar, phase0, ssz} from "@lodestar/types";
import {toPubkeyHex} from "@lodestar/utils";
import {IndicesService} from "../../src/services/indices.js";
import {Signer, SignerLocalXmss, SignerType, ValidatorStore} from "../../src/services/validatorStore.js";
import {XmssLeafStore} from "../../src/slashingProtection/xmssLeaf.js";
import {toValidatorPubkey, xmssMessage} from "../../src/util/xmss.js";
import {getApiClientStub} from "../utils/apiStub.js";
import {testLogger} from "../utils/logger.js";
import {SlashingProtectionMock} from "../utils/slashingProtectionMock.js";

describe("ValidatorStore with XMSS keys", () => {
  const izarAtGenesis: ChainConfig = {
    ...chainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 0,
  };
  const slot = 3 * SLOTS_PER_EPOCH + 1;
  const epoch = 3;
  const blsSecretKey = SecretKey.fromKeygen(new Uint8Array(32).fill(1));
  const blsPubkey = blsSecretKey.toPublicKey().toBytes();

  let signer: SignerLocalXmss;
  let xmssPubkey: Uint8Array;
  let pubkey: Uint8Array;
  let dbLocation: string;
  let db: LevelDbController;
  let leafStore: XmssLeafStore;

  beforeAll(async () => {
    const xmssKey = await XmssSecretKey.generate(new Uint8Array(32).fill(2), 0, 63);
    const vrfTree = await VrfTree.build(new Uint8Array(32).fill(3), 0, 255);
    signer = {type: SignerType.LocalXmss, xmssKey, vrfTree};
    xmssPubkey = xmssKey.publicKey();
    pubkey = toValidatorPubkey(xmssPubkey);
  });

  beforeEach(async () => {
    dbLocation = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-xmss-store-"));
    db = await LevelDbController.create({name: dbLocation}, {logger: testLogger()});
    leafStore = new XmssLeafStore(db);
    await leafStore.initialize(xmssPubkey);
  });

  afterEach(async () => {
    await db.close();
    fs.rmSync(dbLocation, {recursive: true, force: true});
  });

  async function initStore(customConfig: ChainConfig = izarAtGenesis): Promise<ValidatorStore> {
    const config = createBeaconConfig(customConfig, Buffer.alloc(32, 0xdd));
    const signers: Signer[] = [signer, {type: SignerType.Local, secretKey: blsSecretKey}];
    return ValidatorStore.init(
      {
        config,
        slashingProtection: new SlashingProtectionMock(),
        indicesService: new IndicesService(testLogger(), getApiClientStub(), null),
        doppelgangerService: null,
        metrics: null,
        xmssLeafStore: leafStore,
      },
      signers
    );
  }

  function attestation(dutyPubkey: Uint8Array): {duty: routes.validator.AttesterDuty; data: phase0.AttestationData} {
    const data: phase0.AttestationData = {
      slot,
      index: 1,
      beaconBlockRoot: Buffer.alloc(32, 1),
      source: {epoch: epoch - 1, root: Buffer.alloc(32, 2)},
      target: {epoch, root: Buffer.alloc(32, 3)},
    };
    const duty: routes.validator.AttesterDuty = {
      pubkey: dutyPubkey,
      validatorIndex: 7,
      committeeIndex: 2,
      committeeLength: 16,
      committeesAtSlot: 4,
      validatorCommitteeIndex: 5,
      isAggregator: false,
      aggregatorPosition: 0,
      slot,
    };
    return {duty, data};
  }

  it("names the validator by the 48-byte form of its XMSS public key", async () => {
    const store = await initStore();
    expect(store.hasVotingPubkey(toPubkeyHex(pubkey))).toBe(true);
    expect(pubkey.subarray(0, pubkey.length - xmssPubkey.length)).toEqual(
      new Uint8Array(pubkey.length - xmssPubkey.length)
    );
  });

  it("signs each attestation at a new leaf", async () => {
    const store = await initStore();
    const config = createBeaconConfig(izarAtGenesis, Buffer.alloc(32, 0xdd));
    const {duty, data} = attestation(pubkey);
    const signingRoot = computeSigningRoot(
      ssz.phase0.AttestationData,
      data,
      config.getDomain(computeStartSlotAtEpoch(epoch), DOMAIN_BEACON_ATTESTER)
    );

    const first = await store.signAttestation(duty, data, epoch);
    const second = await store.signAttestation(duty, data, epoch);

    expect(first).toMatchObject({committeeIndex: 2, attesterIndex: 7, data});
    expect(ssz.izar.SingleAttestation.serialize(first as izar.SingleAttestation).length).toBe(
      ssz.izar.SingleAttestation.fixedSize
    );
    expect(xmssVerify(xmssPubkey, xmssMessage(signingRoot), first.signature)).toBe(true);
    expect(xmssVerify(xmssPubkey, xmssMessage(signingRoot), second.signature)).toBe(true);
    expect(second.signature).not.toEqual(first.signature);
    expect(await leafStore.nextLeaf(xmssPubkey, 0, 63)).toBe(3);
  });

  it("signs a block and a payload attestation", async () => {
    const store = await initStore();
    const config = createBeaconConfig(izarAtGenesis, Buffer.alloc(32, 0xdd));

    const block = ssz.izar.BeaconBlock.defaultValue();
    block.slot = slot;
    const signedBlock = await store.signBlock(pubkey, block, slot);
    const blockSigningRoot = computeSigningRoot(
      ssz.izar.BeaconBlock,
      block,
      config.getDomain(slot, DOMAIN_BEACON_PROPOSER)
    );
    expect(xmssVerify(xmssPubkey, xmssMessage(blockSigningRoot), signedBlock.signature)).toBe(true);

    const data = {slot, beaconBlockRoot: Buffer.alloc(32, 4), payloadPresent: true, blobDataAvailable: true};
    const message = await store.signPayloadAttestation({pubkey, validatorIndex: 7, slot}, data, slot);
    const ptcSigningRoot = computeSigningRoot(
      ssz.gloas.PayloadAttestationData,
      data,
      config.getDomain(slot, DOMAIN_PTC_ATTESTER)
    );
    expect(xmssVerify(xmssPubkey, xmssMessage(ptcSigningRoot), message.signature)).toBe(true);
  });

  it("reveals the VRF proof of the slot as the RANDAO reveal", async () => {
    const store = await initStore();
    const proof = store.getVrfProof(pubkey, slot);
    expect(vrfVerify(signer.vrfTree.root(), slot, proof)).toBe(true);
    expect(ssz.izar.VRFProof.serialize(proof).length).toBe(ssz.izar.VRFProof.fixedSize);
    await expect(store.signRandao(pubkey, slot)).rejects.toThrow("RANDAO_REVEAL is not signed");
  });

  it("signs no aggregation, sync committee or exit messages", async () => {
    const store = await initStore();
    await expect(store.signAttestationSelectionProof(pubkey, slot)).rejects.toThrow("is not signed");
    await expect(store.signSyncCommitteeSignature(pubkey, 7, slot, Buffer.alloc(32))).rejects.toThrow("is not signed");
    await expect(store.signVoluntaryExit(pubkey, 7, epoch, slot)).rejects.toThrow("Voluntary exits are not signed");
    expect(await leafStore.nextLeaf(xmssPubkey, 0, 63)).toBe(1);
  });

  it("refuses BLS keys from Izar on and XMSS keys before", async () => {
    const store = await initStore();
    const {duty, data} = attestation(blsPubkey);
    await expect(store.signAttestation(duty, data, epoch)).rejects.toThrow("has no XMSS key");

    const izarLater = await initStore({...izarAtGenesis, IZAR_FORK_EPOCH: epoch + 1});
    const xmssDuty = attestation(pubkey);
    await expect(izarLater.signAttestation(xmssDuty.duty, xmssDuty.data, epoch)).rejects.toThrow(
      "XMSS keys only sign from Izar on"
    );
    expect(await leafStore.nextLeaf(xmssPubkey, 0, 63)).toBe(1);
  });

  it("signs with the BLS key before the Izar fork and with the XMSS key from it", async () => {
    // Izar from the epoch of `slot` on, the epoch before signs with BLS
    const izarAtEpoch = {...izarAtGenesis, IZAR_FORK_EPOCH: epoch};
    const store = await initStore(izarAtEpoch);
    const config = createBeaconConfig(izarAtEpoch, Buffer.alloc(32, 0xdd));

    const pre = attestation(blsPubkey);
    pre.duty.slot = slot - SLOTS_PER_EPOCH;
    pre.data = {...pre.data, slot: pre.duty.slot, source: {...pre.data.source, epoch: epoch - 2}};
    pre.data.target = {epoch: epoch - 1, root: Buffer.alloc(32, 3)};
    const blsSigned = await store.signAttestation(pre.duty, pre.data, epoch - 1);
    expect(blsSigned.signature.length).toBe(96);

    const post = attestation(pubkey);
    const xmssSigned = await store.signAttestation(post.duty, post.data, epoch);
    const signingRoot = computeSigningRoot(
      ssz.phase0.AttestationData,
      post.data,
      config.getDomain(computeStartSlotAtEpoch(epoch), DOMAIN_BEACON_ATTESTER)
    );
    expect(xmssVerify(xmssPubkey, xmssMessage(signingRoot), xmssSigned.signature)).toBe(true);
  });

  it("signs the WOOF header of an aggregate from Izar", async () => {
    const store = await initStore();
    const config = createBeaconConfig(izarAtGenesis, Buffer.alloc(32, 0xdd));
    const {duty, data} = attestation(pubkey);
    const aggregate = ssz.izar.AggregatedAttestation.defaultValue();
    aggregate.aggregate.data = data;
    aggregate.proof = Uint8Array.from([1, 2, 3]);

    const signed = await store.signPqAggregateHeader(duty, aggregate);

    expect(
      ssz.izar.AggregateHeader.equals(signed.message, {
        aggregatorIndex: duty.validatorIndex,
        aggregate: aggregate.aggregate,
        proofChunksRoot: computeProofChunksRoot(aggregate.proof),
      })
    ).toBe(true);
    const signingRoot = computeSigningRoot(
      ssz.izar.AggregateHeader,
      signed.message,
      config.getDomain(slot, DOMAIN_AGGREGATE_AND_PROOF)
    );
    expect(xmssVerify(xmssPubkey, xmssMessage(signingRoot), signed.signature)).toBe(true);
  });
});
