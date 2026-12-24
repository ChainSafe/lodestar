import {describe, expect, it} from "vitest";
import {ContainerType} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ArrayOf, ssz} from "@lodestar/types";
import {BlockHeaderResponse} from "../../../src/beacon/routes/beacon/block.js";
import {getDefinitions} from "../../../src/beacon/routes/beacon/index.js";
import {EventType, getTypeByEvent} from "../../../src/beacon/routes/events.js";

describe("api / signed types across the izar upgrade", () => {
  const config = createChainForkConfig({
    ...chainConfig,
    ALTAIR_FORK_EPOCH: 1,
    BELLATRIX_FORK_EPOCH: 1,
    CAPELLA_FORK_EPOCH: 1,
    DENEB_FORK_EPOCH: 1,
    ELECTRA_FORK_EPOCH: 1,
    FULU_FORK_EPOCH: 1,
    GLOAS_FORK_EPOCH: 1,
    HEZE_FORK_EPOCH: 1,
    IZAR_FORK_EPOCH: 2,
  });
  const {getBlockHeader, getBlockHeaders, getProposerPreferences} = getDefinitions(config);
  const singleAttestationType = getTypeByEvent(config)[EventType.singleAttestation];

  const blsSignature = ssz.BLSSignature.defaultValue().fill(1);
  const xmssSignature = ssz.izar.XMSSSignature.defaultValue().fill(2);
  const izarSlot = 2 * SLOTS_PER_EPOCH;
  const meta = {executionOptimistic: false, finalized: false};

  function getHeader(slot: number, signature: Uint8Array): BlockHeaderResponse {
    const message = {...ssz.phase0.BeaconBlockHeader.defaultValue(), slot, bodyRoot: new Uint8Array(32).fill(3)};
    return {root: new Uint8Array(32).fill(4), canonical: true, header: {message, signature}};
  }

  const testCases = [
    // The event has the Electra type before Electra too
    {fork: ForkName.phase0, slot: SLOTS_PER_EPOCH - 1, types: ssz.electra, signature: blsSignature},
    {fork: ForkName.heze, slot: izarSlot - 1, types: ssz.heze, signature: blsSignature},
    {fork: ForkName.izar, slot: izarSlot, types: ssz.izar, signature: xmssSignature},
  ];

  describe.each(testCases)("$fork", ({slot, types, signature}) => {
    const headerType = new ContainerType({
      root: ssz.Root,
      canonical: ssz.Boolean,
      header: types.SignedBeaconBlockHeader,
    });
    const header = getHeader(slot, signature);

    it("single_attestation event", () => {
      const data = {...ssz.phase0.AttestationData.defaultValue(), slot};
      const attestation = {committeeIndex: 1, attesterIndex: 2, data, signature};
      const json = singleAttestationType.toJson(attestation);

      expect(json).toEqual(types.SingleAttestation.toJson(attestation));
      expect(singleAttestationType.fromJson(json)).toEqual(attestation);
    });

    it("getBlockHeader", () => {
      const {data} = getBlockHeader.resp;
      const json = headerType.toJson(header);
      const bytes = headerType.serialize(header);

      expect(data.toJson(header, meta)).toEqual(json);
      expect(data.fromJson(json, meta)).toEqual(header);
      expect(data.serialize(header, meta)).toEqual(bytes);
      expect(data.deserialize(bytes, meta)).toEqual(header);
    });

    it.each([0, 1, 2])("getBlockHeaders with %d headers", (count) => {
      const {data} = getBlockHeaders.resp;
      const headers = Array.from({length: count}, () => header);
      const json = ArrayOf(headerType).toJson(headers);
      const bytes = ArrayOf(headerType).serialize(headers);

      expect(data.toJson(headers, meta)).toEqual(json);
      expect(data.fromJson(json, meta)).toEqual(headers);
      expect(new Uint8Array(data.serialize(headers, meta))).toEqual(bytes);
      expect(data.deserialize(bytes, meta)).toEqual(headers);
    });
  });

  it("getBlockHeaders with children of the same parent on both sides of the upgrade", () => {
    const {data} = getBlockHeaders.resp;
    const headers = [
      getHeader(izarSlot, xmssSignature),
      getHeader(izarSlot - 1, blsSignature),
      getHeader(izarSlot + 1, xmssSignature),
    ];

    expect(data.fromJson(data.toJson(headers, meta), meta)).toEqual(headers);
    expect(data.deserialize(new Uint8Array(data.serialize(headers, meta)), meta)).toEqual(headers);
  });

  it.each([
    {version: ForkName.gloas, signature: blsSignature},
    {version: ForkName.heze, signature: blsSignature},
    {version: ForkName.izar, signature: xmssSignature},
  ] as const)("getProposerPreferences of $version", ({version, signature}) => {
    const {data} = getProposerPreferences.resp;
    const type = ArrayOf(ssz[version].SignedProposerPreferences);
    const preferences = [1, 2].map((proposalSlot) => ({
      message: {...ssz.gloas.ProposerPreferences.defaultValue(), proposalSlot},
      signature,
    }));
    const json = type.toJson(preferences);
    const bytes = type.serialize(preferences);

    expect(data.toJson(preferences, {version})).toEqual(json);
    expect(data.fromJson(json, {version})).toEqual(preferences);
    expect(data.serialize(preferences, {version})).toEqual(bytes);
    expect(data.deserialize(bytes, {version})).toEqual(preferences);
  });
});
