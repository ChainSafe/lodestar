import {describe, expect, it} from "vitest";
import {Type} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkAll, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ArrayOf, AttesterSlashing, phase0, ssz} from "@lodestar/types";
import {getDefinitions as getPoolDefinitions} from "../../../src/beacon/routes/beacon/pool.js";
import {getDefinitions as getStateDefinitions} from "../../../src/beacon/routes/beacon/state.js";
import {EventType, getTypeByEvent} from "../../../src/beacon/routes/events.js";
import {getDefinitions as getValidatorDefinitions} from "../../../src/beacon/routes/validator.js";
import {MetaHeader} from "../../../src/utils/metadata.js";

describe("api / izar messages", () => {
  const config = createChainForkConfig({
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
  });
  const pool = getPoolDefinitions(config);
  const state = getStateDefinitions(config);
  const validator = getValidatorDefinitions(config);
  // Fastify lower cases header names
  const izarHeaders = {[MetaHeader.Version]: ForkName.izar, "eth-consensus-version": ForkName.izar};

  it("submitPoolAttestationsV2 carries XMSS signatures", () => {
    const args = {signedAttestations: [ssz.izar.SingleAttestation.defaultValue()]};
    const {req} = pool.submitPoolAttestationsV2;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it("submitPayloadAttestationMessages carries XMSS signatures", () => {
    const args = {payloadAttestationMessages: [ssz.izar.PayloadAttestationMessage.defaultValue()]};
    const {req} = pool.submitPayloadAttestationMessages;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it("submitProposerPreferences carries XMSS signatures", () => {
    const args = {signedProposerPreferences: [ssz.izar.SignedProposerPreferences.defaultValue()]};
    const {req} = validator.submitProposerPreferences;
    const sszReq = req.writeReqSsz(args);
    expect(sszReq.headers?.[MetaHeader.Version]).toBe(ForkName.izar);
    expect(req.parseReqSsz({body: sszReq.body, headers: izarHeaders})).toEqual(args);
    expect(req.parseReqJson({body: req.writeReqJson(args).body, headers: izarHeaders})).toEqual(args);
  });

  it.each([ForkName.gloas, ForkName.izar] as const)("getStatePtc carries the %s PTC", (fork) => {
    const {PayloadTimelinessCommittee} = ssz[fork];
    const validators = Array.from({length: PayloadTimelinessCommittee.length}, (_, i) => i);
    const ptc = {slot: 9, validators};
    const meta = {executionOptimistic: false, finalized: false};
    const {data} = state.getStatePtc.resp;

    const json = data.toJson(ptc, meta);
    expect(json).toEqual({slot: "9", validators: validators.map(String)});
    expect(data.fromJson(json, meta)).toEqual(ptc);

    // Container{slot: Slot, validators: Vector[ValidatorIndex, PTC_SIZE]}, a vector adds no offset
    const bytes = data.serialize(ptc, meta);
    expect(bytes).toEqual(
      new Uint8Array([...ssz.Slot.serialize(ptc.slot), ...PayloadTimelinessCommittee.serialize(validators)])
    );
    expect(data.deserialize(bytes, meta)).toEqual(ptc);
  });
});

describe("api / slashings across the izar fork", () => {
  const config = createChainForkConfig({
    ...chainConfig,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
    HEZE_FORK_EPOCH: 0,
    IZAR_FORK_EPOCH: 1,
  });
  const pool = getPoolDefinitions(config);
  const events = getTypeByEvent(config);

  const testCases: {
    fork: ForkName;
    slot: number;
    attesterSlashingType: Type<AttesterSlashing<ForkAll>>;
    attestationSignature: AttesterSlashing<ForkAll>["attestation1"]["signature"];
    proposerSlashingType: Type<phase0.ProposerSlashing>;
    headerSignature: Uint8Array;
  }[] = [
    {
      fork: ForkName.heze,
      slot: SLOTS_PER_EPOCH - 1,
      attesterSlashingType: ssz.electra.AttesterSlashing as Type<AttesterSlashing<ForkAll>>,
      attestationSignature: ssz.BLSSignature.defaultValue().fill(1),
      proposerSlashingType: ssz.phase0.ProposerSlashing,
      headerSignature: ssz.BLSSignature.defaultValue().fill(2),
    },
    {
      fork: ForkName.izar,
      slot: SLOTS_PER_EPOCH,
      attesterSlashingType: ssz.izar.AttesterSlashing as Type<AttesterSlashing<ForkAll>>,
      attestationSignature: [
        ssz.izar.XMSSSignature.defaultValue().fill(1),
        ssz.izar.XMSSSignature.defaultValue().fill(2),
      ],
      proposerSlashingType: ssz.izar.ProposerSlashing,
      headerSignature: ssz.izar.XMSSSignature.defaultValue().fill(3),
    },
  ];

  describe.each(testCases)(
    "$fork",
    ({fork, slot, attesterSlashingType, attestationSignature, proposerSlashingType, headerSignature}) => {
      const headers = {[MetaHeader.Version]: fork, "eth-consensus-version": fork};

      const attestation = (root: number) => ({
        attestingIndices: [1, 2],
        data: {
          ...ssz.phase0.AttestationDataBigint.defaultValue(),
          slot: BigInt(slot),
          beaconBlockRoot: new Uint8Array(32).fill(root),
        },
        signature: attestationSignature,
      });
      const attesterSlashing = {
        attestation1: attestation(1),
        attestation2: attestation(2),
      } as AttesterSlashing<ForkAll>;

      const signedHeader = (root: number) => ({
        message: {
          ...ssz.phase0.BeaconBlockHeaderBigint.defaultValue(),
          slot: BigInt(slot),
          bodyRoot: new Uint8Array(32).fill(root),
        },
        signature: headerSignature,
      });
      const proposerSlashing = {signedHeader1: signedHeader(1), signedHeader2: signedHeader(2)};

      it("submitPoolAttesterSlashingsV2", () => {
        const {req} = pool.submitPoolAttesterSlashingsV2;
        const args = {attesterSlashing};

        const jsonReq = req.writeReqJson(args);
        expect(jsonReq).toEqual({
          body: attesterSlashingType.toJson(attesterSlashing),
          headers: {[MetaHeader.Version]: fork},
        });
        expect(req.parseReqJson({body: jsonReq.body, headers})).toEqual(args);

        const sszReq = req.writeReqSsz(args);
        expect(sszReq).toEqual({
          body: attesterSlashingType.serialize(attesterSlashing),
          headers: {[MetaHeader.Version]: fork},
        });
        expect(req.parseReqSsz({body: sszReq.body, headers})).toEqual(args);
      });

      it("submitPoolProposerSlashings", () => {
        const {req} = pool.submitPoolProposerSlashings;
        const args = {proposerSlashing};

        const jsonReq = req.writeReqJson(args);
        expect(jsonReq).toEqual({body: proposerSlashingType.toJson(proposerSlashing)});
        expect(req.parseReqJson(jsonReq)).toEqual(args);

        const sszReq = req.writeReqSsz(args);
        expect(sszReq).toEqual({body: proposerSlashingType.serialize(proposerSlashing)});
        expect(req.parseReqSsz(sszReq)).toEqual(args);
      });

      it.each([0, 1, 2])("getPoolAttesterSlashingsV2 with %d slashings", (count) => {
        const {data} = pool.getPoolAttesterSlashingsV2.resp;
        const slashings = Array.from({length: count}, () => attesterSlashing);
        const listType = ArrayOf(attesterSlashingType);
        const meta = {version: fork};

        expect(data.toJson(slashings, meta)).toEqual(listType.toJson(slashings));
        expect(data.fromJson(listType.toJson(slashings), meta)).toEqual(slashings);
        expect(data.serialize(slashings, meta)).toEqual(listType.serialize(slashings));
        expect(data.deserialize(listType.serialize(slashings), meta)).toEqual(slashings);
      });

      it.each([0, 1, 2])("getPoolProposerSlashings with %d slashings", (count) => {
        const {data} = pool.getPoolProposerSlashings.resp;
        const slashings = Array.from({length: count}, () => proposerSlashing);
        const listType = ArrayOf(proposerSlashingType);

        expect(data.toJson(slashings, undefined)).toEqual(listType.toJson(slashings));
        expect(data.fromJson(listType.toJson(slashings), undefined)).toEqual(slashings);
        expect(data.serialize(slashings, undefined)).toEqual(listType.serialize(slashings));
        expect(data.deserialize(listType.serialize(slashings), undefined)).toEqual(slashings);
      });

      it("getPoolProposerSlashings with an ssz size that fits both types", () => {
        const {data} = pool.getPoolProposerSlashings.resp;
        // 26 Izar slashings are as long as 297 earlier ones
        const slashings = Array.from({length: fork === ForkName.izar ? 26 : 297}, () => proposerSlashing);
        const bytes = ArrayOf(proposerSlashingType).serialize(slashings);

        expect(bytes.length).toBe(123_552);
        expect(data.deserialize(bytes, undefined)).toEqual(slashings);
      });

      it("attester_slashing event", () => {
        const type = events[EventType.attesterSlashing];
        const json = type.toJson(attesterSlashing);

        expect(json).toEqual(attesterSlashingType.toJson(attesterSlashing));
        expect(type.fromJson(json)).toEqual(attesterSlashing);
      });

      it("proposer_slashing event", () => {
        const type = events[EventType.proposerSlashing];
        const json = type.toJson(proposerSlashing);

        expect(json).toEqual(proposerSlashingType.toJson(proposerSlashing));
        expect(type.fromJson(json)).toEqual(proposerSlashing);
      });
    }
  );
});
