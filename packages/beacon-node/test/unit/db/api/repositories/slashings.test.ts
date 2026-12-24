import {describe, expect, it} from "vitest";
import {Type} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {Db} from "@lodestar/db";
import {ForkAll, XMSS_SIGNATURE_SIZE} from "@lodestar/params";
import {AttesterSlashing, ssz} from "@lodestar/types";
import {AttesterSlashingRepository} from "../../../../../src/db/repositories/attesterSlashing.js";
import {ProposerSlashingRepository} from "../../../../../src/db/repositories/proposerSlashing.js";

const db = {} as Partial<Db> as Db;

describe("AttesterSlashingRepository", () => {
  const repository = new AttesterSlashingRepository(config, db);

  it.each<{name: string; type: Type<AttesterSlashing<ForkAll>>; signature: Uint8Array | Uint8Array[]}>([
    {name: "phase0", type: ssz.phase0.AttesterSlashing, signature: Buffer.alloc(96, 1)},
    {name: "electra", type: ssz.electra.AttesterSlashing, signature: Buffer.alloc(96, 1)},
    {name: "gloas", type: ssz.gloas.AttesterSlashing, signature: Buffer.alloc(96, 1)},
    {name: "izar", type: ssz.izar.AttesterSlashing, signature: [1, 2].map((i) => Buffer.alloc(XMSS_SIGNATURE_SIZE, i))},
  ])("stores a slashing of $name", ({type, signature}) => {
    const slashing = type.defaultValue();
    for (const attestation of [slashing.attestation1, slashing.attestation2]) {
      attestation.attestingIndices = [10, 11];
      attestation.signature = signature;
    }
    slashing.attestation2.data.beaconBlockRoot = Buffer.alloc(32, 1);

    const data = repository.encodeValue(slashing);
    expect(data).toEqual(type.serialize(slashing));
    expect(type.equals(repository.decodeValue(data), slashing)).toBe(true);
  });
});

describe("ProposerSlashingRepository", () => {
  const repository = new ProposerSlashingRepository(config, db);

  it.each([
    {name: "phase0", type: ssz.phase0.ProposerSlashing, signatureSize: 96},
    {name: "izar", type: ssz.izar.ProposerSlashing, signatureSize: XMSS_SIGNATURE_SIZE},
  ])("stores a slashing of $name", ({type, signatureSize}) => {
    const slashing = type.defaultValue();
    for (const signedHeader of [slashing.signedHeader1, slashing.signedHeader2]) {
      signedHeader.message.proposerIndex = 10;
      signedHeader.signature = Buffer.alloc(signatureSize, 1);
    }
    slashing.signedHeader2.message.bodyRoot = Buffer.alloc(32, 1);

    const data = repository.encodeValue(slashing);
    expect(data).toEqual(type.serialize(slashing));
    expect(type.equals(repository.decodeValue(data), slashing)).toBe(true);
  });
});
