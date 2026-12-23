import {describe, expect, it} from "vitest";
import {
  BUILDER_DEPOSIT_REQUEST_TYPE,
  BUILDER_EXIT_REQUEST_TYPE,
  BUILDER_PQ_REGISTRATION_REQUEST_TYPE,
  CELLS_PER_EXT_BLOB,
  CONSOLIDATION_REQUEST_TYPE,
  DEPOSIT_REQUEST_TYPE,
  ForkName,
  MAX_DEPOSIT_REQUESTS_PER_PAYLOAD,
  VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE,
  WITHDRAWAL_REQUEST_TYPE,
} from "@lodestar/params";
import {ExecutionRequests, gloas, heze, izar, ssz} from "@lodestar/types";
import {fromHex, strip0xPrefix, toHex} from "@lodestar/utils";
import {
  BLOB_BYTES,
  BlobAndProofV2Rpc,
  PROOF_BYTES,
  deserializeBlobAndProofsV2,
  deserializeBlobAndProofsV2IntoBytes,
  deserializeExecutionRequests,
  serializeExecutionRequests,
} from "../../../../src/execution/engine/types.js";

describe("execution / engine / types", () => {
  describe("serializeExecutionRequests", () => {
    it("should serialize execution requests according to EIP-7685", () => {
      const executionRequests: ExecutionRequests = {
        deposits: [ssz.electra.DepositRequest.defaultValue()],
        withdrawals: [ssz.electra.WithdrawalRequest.defaultValue()],
        consolidations: [ssz.electra.ConsolidationRequest.defaultValue()],
      };

      const serialized = serializeExecutionRequests(ForkName.electra, executionRequests).map(strip0xPrefix);

      // Assert 1-byte request_type prefix is set correctly
      expect(serialized.length).toBe(3);
      expect(Number(serialized[0].substring(0, 2))).toBe(DEPOSIT_REQUEST_TYPE);
      expect(Number(serialized[1].substring(0, 2))).toBe(WITHDRAWAL_REQUEST_TYPE);
      expect(Number(serialized[2].substring(0, 2))).toBe(CONSOLIDATION_REQUEST_TYPE);

      // Assert execution requests can be deserialized
      expect(ssz.electra.DepositRequests.deserialize(fromHex(serialized[0].slice(2)))).toEqual(
        executionRequests.deposits
      );
      expect(ssz.electra.WithdrawalRequests.deserialize(fromHex(serialized[1].slice(2)))).toEqual(
        executionRequests.withdrawals
      );
      expect(ssz.electra.ConsolidationRequests.deserialize(fromHex(serialized[2].slice(2)))).toEqual(
        executionRequests.consolidations
      );
    });

    it("should omit empty requests when serializing data", () => {
      const executionRequests: ExecutionRequests = {
        deposits: [ssz.electra.DepositRequest.defaultValue()],
        withdrawals: [],
        consolidations: [ssz.electra.ConsolidationRequest.defaultValue()],
      };

      const serialized = serializeExecutionRequests(ForkName.electra, executionRequests).map(strip0xPrefix);

      // Assert withdrawals are omitted
      expect(serialized.length).toBe(2);
      expect(Number(serialized[0].substring(0, 2))).toBe(DEPOSIT_REQUEST_TYPE);
      expect(Number(serialized[1].substring(0, 2))).toBe(CONSOLIDATION_REQUEST_TYPE);

      // Assert execution requests can be deserialized
      expect(ssz.electra.DepositRequests.deserialize(fromHex(serialized[0].slice(2)))).toEqual(
        executionRequests.deposits
      );
      expect(ssz.electra.ConsolidationRequests.deserialize(fromHex(serialized[1].slice(2)))).toEqual(
        executionRequests.consolidations
      );
    });

    it("should return an empty array if all requests are empty", () => {
      const executionRequests: ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
      };

      const serialized = serializeExecutionRequests(ForkName.electra, executionRequests);

      expect(serialized.length).toBe(0);
    });

    it("should serialize builder requests post-gloas", () => {
      const executionRequests: gloas.ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
        builderDeposits: [ssz.gloas.BuilderDepositRequest.defaultValue()],
        builderExits: [ssz.gloas.BuilderExitRequest.defaultValue()],
      };

      const serialized = serializeExecutionRequests(ForkName.gloas, executionRequests).map(strip0xPrefix);

      expect(serialized.length).toBe(2);
      expect(Number(serialized[0].substring(0, 2))).toBe(BUILDER_DEPOSIT_REQUEST_TYPE);
      expect(Number(serialized[1].substring(0, 2))).toBe(BUILDER_EXIT_REQUEST_TYPE);
    });

    it("should skip builder requests pre-gloas", () => {
      const executionRequests: gloas.ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
        builderDeposits: [ssz.gloas.BuilderDepositRequest.defaultValue()],
        builderExits: [ssz.gloas.BuilderExitRequest.defaultValue()],
      };

      // Builder requests (0x03/0x04) only exist post-gloas; pre-gloas they are not emitted
      const serialized = serializeExecutionRequests(ForkName.electra, executionRequests);

      expect(serialized.length).toBe(0);
    });

    it("should serialize PQ registration requests post-heze and skip them pre-heze", () => {
      const executionRequests: heze.ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
        builderDeposits: [],
        builderExits: [],
        validatorPqRegistrations: [ssz.heze.ValidatorPQRegistrationRequest.defaultValue()],
        builderPqRegistrations: [ssz.heze.BuilderPQRegistrationRequest.defaultValue()],
      };

      const serialized = serializeExecutionRequests(ForkName.heze, executionRequests).map(strip0xPrefix);

      expect(serialized.length).toBe(2);
      expect(Number(serialized[0].substring(0, 2))).toBe(VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE);
      expect(Number(serialized[1].substring(0, 2))).toBe(BUILDER_PQ_REGISTRATION_REQUEST_TYPE);
      expect(ssz.heze.ValidatorPQRegistrationRequests.deserialize(fromHex(serialized[0].slice(2)))).toEqual(
        executionRequests.validatorPqRegistrations
      );
      expect(ssz.heze.BuilderPQRegistrationRequests.deserialize(fromHex(serialized[1].slice(2)))).toEqual(
        executionRequests.builderPqRegistrations
      );

      expect(serializeExecutionRequests(ForkName.gloas, executionRequests).length).toBe(0);
    });
  });

  describe("deserializeExecutionRequests", () => {
    // From https://github.com/ethereum/execution-apis/blob/f6a6f52bccdb05f8b2f894a56fe1232432069d65/src/engine/openrpc/methods/payload.yaml#L553-L556
    const serializedRequests: string[] = [
      "0x0096a96086cff07df17668f35f7418ef8798079167e3f4f9b72ecde17b28226137cf454ab1dd20ef5d924786ab3483c2f9003f" +
        "5102dabe0a27b1746098d1dc17a5d3fbd478759fea9287e4e419b3c3cef20100000000000000b1acdb2c4d3df3f1b8d3bfd334" +
        "21660df358d84d78d16c4603551935f4b67643373e7eb63dcb16ec359be0ec41fee33b03a16e80745f2374ff1d3c352508ac5d" +
        "857c6476d3c3bcf7e6ca37427c9209f17be3af5264c0e2132b3dd1156c28b4e9f000000000000000a5c85a60ba2905c215f6a1" +
        "2872e62b1ee037051364244043a5f639aa81b04a204c55e7cc851f29c7c183be253ea1510b001db70c485b6264692f26b8aeaa" +
        "b5b0c384180df8e2184a21a808a3ec8e86ca01000000000000009561731785b48cf1886412234531e4940064584463e96ac63a" +
        "1a154320227e333fb51addc4a89b7e0d3f862d7c1fd4ea03bd8eb3d8806f1e7daf591cbbbb92b0beb74d13c01617f22c5026b4" +
        "f9f9f294a8a7c32db895de3b01bee0132c9209e1f100000000000000",
      "0x01a94f5374fce5edbc8e2a8697c15331677e6ebf0b85103a5617937691dfeeb89b86a80d5dc9e3c9d3a1a0e7ce311e26e0bb73" +
        "2eabaa47ffa288f0d54de28209a62a7d29d0000000000000000000000000000000000000000000000000000010f698daeed734" +
        "da114470da559bd4b4c7259e1f7952555241dcbc90cf194a2ef676fc6005f3672fada2a3645edb297a75530100000000000000",
      "0x02a94f5374fce5edbc8e2a8697c15331677e6ebf0b85103a5617937691dfeeb89b86a80d5dc9e3c9d3a1a0e7ce311e26e0bb73" +
        "2eabaa47ffa288f0d54de28209a62a7d29d098daeed734da114470da559bd4b4c7259e1f7952555241dcbc90cf194a2ef676fc" +
        "6005f3672fada2a3645edb297a7553",
    ];

    it("should deserialize execution requests according to EIP-7685", () => {
      const executionRequests = deserializeExecutionRequests(ForkName.electra, serializedRequests);

      expect(executionRequests.deposits.length).toBe(2);
      expect(executionRequests.withdrawals.length).toBe(2);
      expect(executionRequests.consolidations.length).toBe(1);

      expect(serializeExecutionRequests(ForkName.electra, executionRequests)).toEqual(serializedRequests);
    });

    it("should correctly deserialize if execution request is omitted", () => {
      const serializedOmitted = [serializedRequests[0], serializedRequests[2]];

      const executionRequests = deserializeExecutionRequests(ForkName.electra, serializedOmitted);

      expect(executionRequests.deposits.length).toBe(2);
      expect(executionRequests.withdrawals.length).toBe(0);
      expect(executionRequests.consolidations.length).toBe(1);

      expect(serializeExecutionRequests(ForkName.electra, executionRequests)).toEqual(serializedOmitted);
    });

    it("should throw an error if execution requests order is incorrect", () => {
      const serializedUnordered = [serializedRequests[0], serializedRequests[2], serializedRequests[1]];

      expect(() => deserializeExecutionRequests(ForkName.electra, serializedUnordered)).toThrow();
    });

    it("should throw an error if execution request is missing type prefix", () => {
      const serializedNoPrefix = [serializedRequests[0], `0x${serializedRequests[1].slice(4)}`];

      expect(() => deserializeExecutionRequests(ForkName.electra, serializedNoPrefix)).toThrow();
    });

    it("should throw an error if execution request has incorrect prefix", () => {
      const serializedWrongPrefix = [serializedRequests[0], `0x05${serializedRequests[1].slice(4)}`];

      expect(() => deserializeExecutionRequests(ForkName.electra, serializedWrongPrefix)).toThrow();
    });

    it("should throw an error if execution request has no data", () => {
      const serializedNoData = [serializedRequests[0], "0x01", serializedRequests[2]];

      expect(() => deserializeExecutionRequests(ForkName.electra, serializedNoData)).toThrow();
    });

    it("should reject builder requests pre-gloas and deserialize them post-gloas", () => {
      const gloasRequests: gloas.ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
        builderDeposits: [ssz.gloas.BuilderDepositRequest.defaultValue()],
        builderExits: [ssz.gloas.BuilderExitRequest.defaultValue()],
      };
      const serialized = serializeExecutionRequests(ForkName.gloas, gloasRequests);

      // post-gloas: builder requests are accepted and round-trip
      const deserialized = deserializeExecutionRequests(ForkName.gloas, serialized) as gloas.ExecutionRequests;
      expect(deserialized.builderDeposits).toEqual(gloasRequests.builderDeposits);
      expect(deserialized.builderExits).toEqual(gloasRequests.builderExits);
      expect(serializeExecutionRequests(ForkName.gloas, deserialized)).toEqual(serialized);

      // pre-gloas: builder request types must be rejected, not silently accepted
      expect(() => deserializeExecutionRequests(ForkName.electra, serialized)).toThrow();
    });

    it("should only limit deposit requests pre-gloas", () => {
      const executionRequests: ExecutionRequests = {
        deposits: Array.from({length: MAX_DEPOSIT_REQUESTS_PER_PAYLOAD + 1}, () =>
          ssz.electra.DepositRequest.defaultValue()
        ),
        withdrawals: [],
        consolidations: [],
      };
      const serialized = serializeExecutionRequests(ForkName.electra, executionRequests);

      expect(deserializeExecutionRequests(ForkName.gloas, serialized).deposits.length).toBe(
        MAX_DEPOSIT_REQUESTS_PER_PAYLOAD + 1
      );
      expect(() => deserializeExecutionRequests(ForkName.electra, serialized)).toThrow();
    });

    it("should include empty builder fields when deserializing post-gloas without builder requests", () => {
      // EL omits builder requests (no 0x03/0x04). Post-gloas result must still carry empty
      // builderDeposits/builderExits so downstream gloas SSZ/hashTreeRoot never sees undefined.
      const electraRequests: ExecutionRequests = {
        deposits: [ssz.electra.DepositRequest.defaultValue()],
        withdrawals: [ssz.electra.WithdrawalRequest.defaultValue()],
        consolidations: [ssz.electra.ConsolidationRequest.defaultValue()],
      };
      const serialized = serializeExecutionRequests(ForkName.electra, electraRequests);

      const deserialized = deserializeExecutionRequests(ForkName.gloas, serialized) as gloas.ExecutionRequests;
      expect(deserialized.deposits).toEqual(electraRequests.deposits);
      expect(deserialized.builderDeposits).toEqual([]);
      expect(deserialized.builderExits).toEqual([]);
    });

    it("should reject PQ registration requests pre-heze and deserialize them post-heze", () => {
      const hezeRequests: heze.ExecutionRequests = {
        deposits: [],
        withdrawals: [],
        consolidations: [],
        builderDeposits: [],
        builderExits: [],
        validatorPqRegistrations: [
          {
            sourceAddress: new Uint8Array(20).fill(0x11),
            validatorPubkey: new Uint8Array(48).fill(0x22),
            pqData: new Uint8Array(80).fill(0x33),
            sweepThreshold: 32,
          },
        ],
        builderPqRegistrations: [
          {
            sourceAddress: new Uint8Array(20).fill(0x44),
            builderPubkey: new Uint8Array(48).fill(0x55),
            pqData: new Uint8Array(40).fill(0x66),
          },
        ],
      };
      const serialized = serializeExecutionRequests(ForkName.heze, hezeRequests);

      const deserialized = deserializeExecutionRequests(ForkName.heze, serialized) as heze.ExecutionRequests;
      expect(deserialized.validatorPqRegistrations).toEqual(hezeRequests.validatorPqRegistrations);
      expect(deserialized.builderPqRegistrations).toEqual(hezeRequests.builderPqRegistrations);
      expect(serializeExecutionRequests(ForkName.heze, deserialized)).toEqual(serialized);

      expect(() => deserializeExecutionRequests(ForkName.gloas, serialized)).toThrow();
      expect(() => deserializeExecutionRequests(ForkName.heze, [...serialized, "0x0700"])).toThrow();
    });

    it("should reject voluntary exit and sweep threshold requests pre-izar and deserialize them post-izar", () => {
      const voluntaryExit = {pubkey: new Uint8Array(40).fill(0x33)};
      const sweepThresholds = [
        {
          sourceAddress: new Uint8Array(20).fill(0x11),
          validatorPubkey: new Uint8Array(40).fill(0x22),
          threshold: BigInt(4096_000_000_000),
        },
        {
          sourceAddress: new Uint8Array(20).fill(0x11),
          validatorPubkey: new Uint8Array(40).fill(0x22),
          threshold: BigInt("0xffffffffffffffff"),
        },
      ];
      const serialized = [
        "0x07" + toHex(ssz.izar.VoluntaryExitRequests.serialize([voluntaryExit])).slice(2),
        "0x08" + toHex(ssz.izar.SweepThresholdRequests.serialize(sweepThresholds)).slice(2),
      ];

      const deserialized = deserializeExecutionRequests(ForkName.izar, serialized) as izar.ExecutionRequests;
      expect(deserialized.voluntaryExits).toEqual([voluntaryExit]);
      expect(deserialized.sweepThresholds).toEqual(sweepThresholds);
      expect(serializeExecutionRequests(ForkName.izar, deserialized)).toEqual(serialized);

      expect(() => deserializeExecutionRequests(ForkName.heze, [serialized[0]])).toThrow();
      expect(() => deserializeExecutionRequests(ForkName.heze, [serialized[1]])).toThrow();
    });

    it("should include empty PQ registration fields when deserializing post-heze without PQ requests", () => {
      const electraRequests: ExecutionRequests = {
        deposits: [ssz.electra.DepositRequest.defaultValue()],
        withdrawals: [],
        consolidations: [],
      };
      const serialized = serializeExecutionRequests(ForkName.electra, electraRequests);

      const deserialized = deserializeExecutionRequests(ForkName.heze, serialized) as heze.ExecutionRequests;
      expect(deserialized.deposits).toEqual(electraRequests.deposits);
      expect(deserialized.builderDeposits).toEqual([]);
      expect(deserialized.builderExits).toEqual([]);
      expect(deserialized.validatorPqRegistrations).toEqual([]);
      expect(deserialized.builderPqRegistrations).toEqual([]);
    });
  });

  describe("deserializeBlobAndProofsV2IntoBytes", () => {
    function blobAndProofsRpc(fill: number): BlobAndProofV2Rpc {
      return {
        blob: toHex(new Uint8Array(BLOB_BYTES).fill(fill)),
        proofs: Array.from({length: CELLS_PER_EXT_BLOB}, (_, i) =>
          toHex(new Uint8Array(PROOF_BYTES).fill((fill + i) % 256))
        ),
      };
    }

    it("should decode the same values as deserializeBlobAndProofsV2", () => {
      const data = blobAndProofsRpc(0x11);
      const res = deserializeBlobAndProofsV2IntoBytes(data, new Uint8Array(BLOB_BYTES));
      const expected = deserializeBlobAndProofsV2(data);

      expect(res.blob).toEqual(expected.blob);
      expect(res.proofs).toEqual(expected.proofs);
    });

    it("should keep proofs of a previous response when the buffer is reused", () => {
      const buffer = new Uint8Array(BLOB_BYTES);
      const first = deserializeBlobAndProofsV2IntoBytes(blobAndProofsRpc(0x11), buffer);
      const firstProofsCopy = first.proofs.map((proof) => Uint8Array.from(proof));

      const second = deserializeBlobAndProofsV2IntoBytes(blobAndProofsRpc(0xaa), buffer);

      expect(first.blob.buffer).toBe(buffer.buffer);
      expect(second.blob.buffer).toBe(buffer.buffer);
      expect(second.blob[0]).toBe(0xaa);
      expect(first.proofs.length).toBe(CELLS_PER_EXT_BLOB);
      for (let i = 0; i < CELLS_PER_EXT_BLOB; i++) {
        expect(first.proofs[i].length, `proof ${i} length`).toBe(PROOF_BYTES);
        expect(first.proofs[i].buffer, `proof ${i} aliases the pooled buffer`).not.toBe(buffer.buffer);
        expect(first.proofs[i], `proof ${i} changed after buffer reuse`).toEqual(firstProofsCopy[i]);
      }
    });

    it("should throw if the buffer is not exactly one blob", () => {
      const data = blobAndProofsRpc(0x11);
      for (const length of [BLOB_BYTES - 1, BLOB_BYTES + 1, BLOB_BYTES + PROOF_BYTES * CELLS_PER_EXT_BLOB]) {
        expect(
          () => deserializeBlobAndProofsV2IntoBytes(data, new Uint8Array(length)),
          `buffer length ${length}`
        ).toThrow("Invalid buffer length");
      }
    });

    it("should throw if proofs count is not CELLS_PER_EXT_BLOB", () => {
      const data = blobAndProofsRpc(0x11);
      for (const proofs of [data.proofs.slice(1), [...data.proofs, data.proofs[0]], []]) {
        expect(
          () => deserializeBlobAndProofsV2IntoBytes({blob: data.blob, proofs}, new Uint8Array(BLOB_BYTES)),
          `proofs length ${proofs.length}`
        ).toThrow("Invalid proofs length");
      }
    });

    it("should throw if a proof is not PROOF_BYTES long", () => {
      const data = blobAndProofsRpc(0x11);
      for (const badProof of [toHex(new Uint8Array(PROOF_BYTES - 1)), toHex(new Uint8Array(PROOF_BYTES + 1))]) {
        const proofs = [...data.proofs];
        proofs[CELLS_PER_EXT_BLOB - 1] = badProof;
        expect(
          () => deserializeBlobAndProofsV2IntoBytes({blob: data.blob, proofs}, new Uint8Array(BLOB_BYTES)),
          `proof hex ${badProof.length}`
        ).toThrow();
      }
    });

    it("should throw if the blob is not BLOB_BYTES long", () => {
      const data = blobAndProofsRpc(0x11);
      for (const blob of [toHex(new Uint8Array(BLOB_BYTES - 1)), toHex(new Uint8Array(BLOB_BYTES + 1))]) {
        expect(
          () => deserializeBlobAndProofsV2IntoBytes({blob, proofs: data.proofs}, new Uint8Array(BLOB_BYTES)),
          `blob hex ${blob.length}`
        ).toThrow();
      }
    });
  });
});
