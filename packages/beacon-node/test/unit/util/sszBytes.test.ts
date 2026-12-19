import {describe, expect, it} from "vitest";
import {BitArray, SerializedList} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {ForkName, MAX_COMMITTEES_PER_SLOT, XMSS_SIGNATURE_SIZE} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {
  CommitteeIndex,
  Epoch,
  RootHex,
  SingleAttestation,
  Slot,
  ValidatorIndex,
  deneb,
  electra,
  gloas,
  isElectraSingleAttestation,
  phase0,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {fromHex, toHex, toRootHex} from "@lodestar/utils";
import {getParentRootFromSignedBlock} from "../../../src/chain/archiveStore/utils/archiveBlocks.js";
import {kzg} from "../../../src/util/kzg.js";
import {
  getAggregationBitsFromAttestationSerialized,
  getAttDataFromAttestationSerialized,
  getAttDataFromSignedAggregateAndProofElectra,
  getAttDataFromSignedAggregateAndProofPhase0,
  getAttDataFromSingleAttestationSerialized,
  getAttesterIndexFromSingleAttestationSerialized,
  getBeaconBlockRootFromDataColumnSidecarSerialized,
  getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized,
  getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized,
  getBlockRootFromAttestationSerialized,
  getBlockRootFromBeaconAttestationSerialized,
  getBlockRootFromPayloadAttestationMessageSerialized,
  getBlockRootFromSignedAggregateAndProofSerialized,
  getBlockRootFromSignedContributionAndProofSerialized,
  getBlockRootFromSingleAttestationSerialized,
  getBlockRootFromSyncCommitteeMessageSerialized,
  getCommitteeBitsFromSignedAggregateAndProofElectra,
  getCommitteeIndexFromSingleAttestationSerialized,
  getDataIndexFromSignedAggregateAndProofSerialized,
  getDataIndexFromSingleAttestationSerialized,
  getLastProcessedSlotFromBeaconStateSerialized,
  getParentBlockHashFromGloasSignedBeaconBlockSerialized,
  getParentBlockHashFromSignedExecutionPayloadBidSerialized,
  getParentBlockRootFromSignedExecutionPayloadBidSerialized,
  getParentRootFromSignedBeaconBlockSerialized,
  getPayloadPresentFromPayloadAttestationMessageSerialized,
  getSignatureFromAttestationSerialized,
  getSignatureFromSingleAttestationSerialized,
  getSlotFromAttestationSerialized,
  getSlotFromBeaconAttestationSerialized,
  getSlotFromBeaconStateSerialized,
  getSlotFromDataColumnSidecarSerialized,
  getSlotFromExecutionPayloadEnvelopeSerialized,
  getSlotFromPayloadAttestationMessageSerialized,
  getSlotFromSignedAggregateAndProofSerialized,
  getSlotFromSignedBeaconBlockSerialized,
  getSlotFromSignedContributionAndProofSerialized,
  getSlotFromSignedExecutionPayloadBidSerialized,
  getSlotFromSingleAttestationSerialized,
  getSlotFromSyncCommitteeMessageSerialized,
  getTransactionCountFromExecutionPayloadEnvelopeSerialized,
} from "../../../src/util/sszBytes.js";
import {generateRandomBlob} from "../../utils/kzg.js";

describe("SinlgeAttestation SSZ serialized picking", () => {
  const testCases: SingleAttestation[] = [
    ssz.phase0.Attestation.defaultValue(),
    phase0SingleAttestationFromValues(
      4_000_000,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      200_00,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
    ),
    ssz.electra.Attestation.defaultValue(),
    {
      ...electraSingleAttestationFromValues(
        4_000_000,
        127,
        1,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        200_00,
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
      ),
    },
  ];

  for (const [i, attestation] of testCases.entries()) {
    it(`attestation ${i}`, () => {
      const isElectra = isElectraSingleAttestation(attestation);
      const bytes = isElectra
        ? sszTypesFor(ForkName.electra, "SingleAttestation").serialize(attestation)
        : ssz.phase0.Attestation.serialize(attestation);

      if (isElectra) {
        expect(getSlotFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(attestation.data.slot);
        expect(getCommitteeIndexFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(
          attestation.committeeIndex
        );
        expect(getDataIndexFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(attestation.data.index);
        expect(getAttesterIndexFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(
          attestation.attesterIndex
        );
        expect(getBlockRootFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(
          toRootHex(attestation.data.beaconBlockRoot)
        );
        // base64, not hex
        expect(getAttDataFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(
          Buffer.from(ssz.phase0.AttestationData.serialize(attestation.data)).toString("base64")
        );
        expect(getSignatureFromSingleAttestationSerialized(ForkName.electra, bytes)).toEqual(attestation.signature);
      } else {
        expect(getSlotFromAttestationSerialized(bytes)).toBe(attestation.data.slot);
        expect(getCommitteeIndexFromSingleAttestationSerialized(ForkName.phase0, bytes)).toEqual(
          attestation.data.index
        );
        expect(getDataIndexFromSingleAttestationSerialized(ForkName.phase0, bytes)).toEqual(attestation.data.index);
        expect(getBlockRootFromAttestationSerialized(bytes)).toBe(toRootHex(attestation.data.beaconBlockRoot));
        expect(getAggregationBitsFromAttestationSerialized(bytes)?.toBoolArray()).toEqual(
          attestation.aggregationBits.toBoolArray()
        );
        const attDataBase64 = ssz.phase0.AttestationData.serialize(attestation.data);
        expect(getAttDataFromAttestationSerialized(bytes)).toBe(Buffer.from(attDataBase64).toString("base64"));
        expect(getSignatureFromAttestationSerialized(bytes)).toEqual(attestation.signature);
      }
    });
  }

  // negative tests for phase0
  it("getSlotFromAttestationSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 4, 11];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBlockRootFromAttestationSerialized - invalid data", () => {
    const invalidBlockRootDataSizes = [0, 4, 20, 49];
    for (const size of invalidBlockRootDataSizes) {
      expect(getBlockRootFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getAttDataFromAttestationSerialized - invalid data", () => {
    const invalidAttDataBase64DataSizes = [0, 4, 100, 128, 131];
    for (const size of invalidAttDataBase64DataSizes) {
      expect(getAttDataFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getAggregationBitsFromAttestationSerialized - invalid data", () => {
    const invalidAggregationBitsDataSizes = [0, 4, 100, 128, 227];
    for (const size of invalidAggregationBitsDataSizes) {
      expect(getAggregationBitsFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
      expect(getAggregationBitsFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getSignatureFromAttestationSerialized - invalid data", () => {
    const invalidSignatureDataSizes = [0, 4, 100, 128, 227];
    for (const size of invalidSignatureDataSizes) {
      expect(getSignatureFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
      expect(getSignatureFromAttestationSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  // negative tests for electra
  it("getSlotFromSingleAttestationSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 4, 11];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });

  it("getCommitteeIndexFromSingleAttestationSerialized - invalid data", () => {
    const invalidCommitteeIndexDataSizes = [0, 4, 11];
    for (const size of invalidCommitteeIndexDataSizes) {
      expect(getCommitteeIndexFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });

  it("getDataIndexFromSingleAttestationSerialized - invalid data", () => {
    const invalidDataIndexSizes = [0, 4, 11];
    for (const size of invalidDataIndexSizes) {
      expect(getDataIndexFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBlockRootFromSingleAttestationSerialized - invalid data", () => {
    const invalidBlockRootDataSizes = [0, 4, 20, 49];
    for (const size of invalidBlockRootDataSizes) {
      expect(getBlockRootFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });

  it("getAttDataFromSingleAttestationSerialized - invalid data", () => {
    const invalidAttDataBase64DataSizes = [0, 4, 100, 128, 131];
    for (const size of invalidAttDataBase64DataSizes) {
      expect(getAttDataFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });

  it("getSignatureFromSingleAttestationSerialized - invalid data", () => {
    const invalidSignatureDataSizes = [0, 4, 100, 128, 227];
    for (const size of invalidSignatureDataSizes) {
      expect(getSignatureFromSingleAttestationSerialized(ForkName.electra, Buffer.alloc(size))).toBeNull();
    }
  });
});

describe("phase0 SignedAggregateAndProof SSZ serialized picking", () => {
  const testCases: phase0.SignedAggregateAndProof[] = [
    ssz.phase0.SignedAggregateAndProof.defaultValue(),
    phase0SignedAggregateAndProofFromValues(
      4_000_000,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      200_00,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
    ),
  ];

  for (const [i, signedAggregateAndProof] of testCases.entries()) {
    it(`signedAggregateAndProof ${i}`, () => {
      const bytes = ssz.phase0.SignedAggregateAndProof.serialize(signedAggregateAndProof);

      expect(getSlotFromSignedAggregateAndProofSerialized(bytes)).toBe(
        signedAggregateAndProof.message.aggregate.data.slot
      );
      expect(getBlockRootFromSignedAggregateAndProofSerialized(bytes)).toBe(
        toHex(signedAggregateAndProof.message.aggregate.data.beaconBlockRoot)
      );

      const attDataBase64 = ssz.phase0.AttestationData.serialize(signedAggregateAndProof.message.aggregate.data);
      expect(getAttDataFromSignedAggregateAndProofPhase0(bytes)).toBe(Buffer.from(attDataBase64).toString("base64"));
    });
  }

  it("getSlotFromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 4, 11];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromSignedAggregateAndProofSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBlockRootFromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidBlockRootDataSizes = [0, 4, 20, 227];
    for (const size of invalidBlockRootDataSizes) {
      expect(getBlockRootFromSignedAggregateAndProofSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getAttDataBase64FromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidAttDataBase64DataSizes = [0, 4, 100, 128, 339];
    for (const size of invalidAttDataBase64DataSizes) {
      expect(getAttDataFromSignedAggregateAndProofPhase0(Buffer.alloc(size))).toBeNull();
    }
  });
});

describe("electra SignedAggregateAndProof SSZ serialized picking", () => {
  const testCases: electra.SignedAggregateAndProof[] = [
    ssz.electra.SignedAggregateAndProof.defaultValue(),
    electraSignedAggregateAndProofFromValues(
      4_000_000,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      200_00,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
    ),
  ];

  for (const [i, signedAggregateAndProof] of testCases.entries()) {
    it(`signedAggregateAndProof ${i}`, () => {
      const bytes = ssz.electra.SignedAggregateAndProof.serialize(signedAggregateAndProof);

      expect(getSlotFromSignedAggregateAndProofSerialized(bytes)).toBe(
        signedAggregateAndProof.message.aggregate.data.slot
      );
      expect(getBlockRootFromSignedAggregateAndProofSerialized(bytes)).toBe(
        toHex(signedAggregateAndProof.message.aggregate.data.beaconBlockRoot)
      );

      const attDataBase64 = ssz.phase0.AttestationData.serialize(signedAggregateAndProof.message.aggregate.data);
      const committeeBits = ssz.electra.CommitteeBits.serialize(
        signedAggregateAndProof.message.aggregate.committeeBits
      );

      expect(getAttDataFromSignedAggregateAndProofElectra(bytes)).toBe(Buffer.from(attDataBase64).toString("base64"));
      expect(getCommitteeBitsFromSignedAggregateAndProofElectra(bytes)).toBe(
        Buffer.from(committeeBits).toString("base64")
      );
    });
  }

  it("getSlotFromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 4, 11];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromSignedAggregateAndProofSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBlockRootFromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidBlockRootDataSizes = [0, 4, 20, 227];
    for (const size of invalidBlockRootDataSizes) {
      expect(getBlockRootFromSignedAggregateAndProofSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getAttDataBase64FromSignedAggregateAndProofSerialized - invalid data", () => {
    const invalidAttDataBase64DataSizes = [0, 4, 100, 128, 339];
    for (const size of invalidAttDataBase64DataSizes) {
      expect(getAttDataFromSignedAggregateAndProofPhase0(Buffer.alloc(size))).toBeNull();
    }
  });
  it("getSlotFromSignedAggregateAndProofSerialized - invalid data - large slots", () => {
    const serialize = (slot: Slot): Uint8Array => {
      const s = ssz.phase0.SignedAggregateAndProof.defaultValue();
      s.message.aggregate.data.slot = slot;
      return ssz.phase0.SignedAggregateAndProof.serialize(s);
    };
    expect(getSlotFromSignedAggregateAndProofSerialized(serialize(0xffffffff))).toBe(0xffffffff);
    expect(getSlotFromSignedAggregateAndProofSerialized(serialize(0x0100000000))).toBeNull();
  });
});

describe("getDataIndexFromSignedAggregateAndProofSerialized", () => {
  it("phase0 - extracts data.index from aggregate", () => {
    const agg = phase0SignedAggregateAndProofFromValues(
      4_000_000,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      200_00,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
    );
    agg.message.aggregate.data.index = 3;
    const bytes = ssz.phase0.SignedAggregateAndProof.serialize(agg);
    expect(getDataIndexFromSignedAggregateAndProofSerialized(bytes)).toBe(3);
  });

  it("electra - extracts data.index from aggregate", () => {
    const agg = electraSignedAggregateAndProofFromValues(
      4_000_000,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      200_00,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeffffffffffffffffffffffffffffffff"
    );
    agg.message.aggregate.data.index = 7;
    const bytes = ssz.electra.SignedAggregateAndProof.serialize(agg);
    expect(getDataIndexFromSignedAggregateAndProofSerialized(bytes)).toBe(7);
  });

  it("invalid data returns null", () => {
    for (const size of [0, 4, 219]) {
      expect(getDataIndexFromSignedAggregateAndProofSerialized(Buffer.alloc(size))).toBeNull();
    }
  });
});

describe("signedBeaconBlock SSZ serialized picking", () => {
  const testCases = [ssz.phase0.SignedBeaconBlock.defaultValue(), signedBeaconBlockFromValues(1_000_000)];

  for (const [i, signedBeaconBlock] of testCases.entries()) {
    const bytes = ssz.phase0.SignedBeaconBlock.serialize(signedBeaconBlock);
    it(`signedBeaconBlock ${i}`, () => {
      expect(getSlotFromSignedBeaconBlockSerialized(bytes)).toBe(signedBeaconBlock.message.slot);
      expect(getParentRootFromSignedBeaconBlockSerialized(bytes)).toBe(toRootHex(signedBeaconBlock.message.parentRoot));
    });
  }

  it("getSlotFromSignedBeaconBlockSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 50, 104];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromSignedBeaconBlockSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getParentRootFromSignedBeaconBlockSerialized - invalid data", () => {
    for (const size of [0, 100, 147]) {
      expect(getParentRootFromSignedBeaconBlockSerialized(Buffer.alloc(size))).toBeNull();
    }
  });
});

describe("getParentBlockHashFromGloasSignedBeaconBlockSerialized", () => {
  for (const fork of [ForkName.gloas, ForkName.heze] as const) {
    it(`extracts parent block hash from a ${fork} signed beacon block`, () => {
      const signedBeaconBlockType = sszTypesFor(fork).SignedBeaconBlock;
      const signedBeaconBlock = signedBeaconBlockType.defaultValue();
      signedBeaconBlock.message.body.signedExecutionPayloadBid.message.parentBlockHash = Buffer.alloc(32, 0xaa);
      signedBeaconBlock.message.body.voluntaryExits.push(ssz.phase0.SignedVoluntaryExit.defaultValue());
      const bytes = signedBeaconBlockType.serialize(signedBeaconBlock);

      expect(getParentBlockHashFromGloasSignedBeaconBlockSerialized(bytes, fork)).toBe(
        toHex(signedBeaconBlock.message.body.signedExecutionPayloadBid.message.parentBlockHash)
      );
    });
  }

  it("returns null for invalid data", () => {
    for (const [fork, sizes] of [
      [ForkName.gloas, [0, 200, 571]],
      [ForkName.heze, [0, 200, 495]],
    ] as const) {
      for (const size of sizes) {
        expect(
          getParentBlockHashFromGloasSignedBeaconBlockSerialized(Buffer.alloc(size), fork),
          `${fork} ${size}`
        ).toBeNull();
      }
    }
  });
});

describe("getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized", () => {
  const config = createChainForkConfig({
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 5,
    ELECTRA_FORK_EPOCH: 10,
    FULU_FORK_EPOCH: 15,
    GLOAS_FORK_EPOCH: 20,
  });

  it("should return 0 blob count pre deneb", async () => {
    const slot = 1;
    const block = config.getForkTypes(slot).SignedBeaconBlock.defaultValue();
    block.message.slot = slot;
    const blockBytes = config.getForkTypes(slot).SignedBeaconBlock.serialize(block);

    const blobsCount = getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized(config, blockBytes);

    expect(blobsCount).toBe(0);
  });

  it("should return blob count post deneb for empty blobs", async () => {
    const slot = computeStartSlotAtEpoch(5);
    const block = config.getForkTypes(slot).SignedBeaconBlock.defaultValue() as deneb.SignedBeaconBlock;
    block.message.slot = slot;
    block.message.body.blobKzgCommitments = [];
    const blockBytes = config.getForkTypes(slot).SignedBeaconBlock.serialize(block);

    const blobsCount = getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized(config, blockBytes);

    expect(blobsCount).toBe(0);
  });

  it("should return blob count post deneb with blobs", async () => {
    const slot = computeStartSlotAtEpoch(5);
    const block = config.getForkTypes(slot).SignedBeaconBlock.defaultValue() as deneb.SignedBeaconBlock;
    const blobs = [generateRandomBlob(), generateRandomBlob(), generateRandomBlob()];
    const kzgCommitments = blobs.map((blob) => kzg.blobToKzgCommitment(blob));
    block.message.body.blobKzgCommitments = kzgCommitments;
    block.message.slot = slot;
    const blockBytes = config.getForkTypes(slot).SignedBeaconBlock.serialize(block);

    const blobsCount = getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized(config, blockBytes);

    expect(blobsCount).toBe(blobs.length);
  });

  for (const [fork, epoch] of [
    [ForkName.electra, 10],
    [ForkName.fulu, 15],
  ] as const) {
    for (const blobCount of [0, 2]) {
      it(`should return blob count ${blobCount} post ${fork} with execution requests`, () => {
        const slot = computeStartSlotAtEpoch(epoch);
        const block = ssz[fork].SignedBeaconBlock.defaultValue();
        block.message.slot = slot;
        block.message.body.blobKzgCommitments = Array.from({length: blobCount}, () => new Uint8Array(48));
        block.message.body.executionRequests = {
          deposits: [ssz.electra.DepositRequest.defaultValue()],
          withdrawals: [ssz.electra.WithdrawalRequest.defaultValue()],
          consolidations: [ssz.electra.ConsolidationRequest.defaultValue()],
        };
        const blockBytes = ssz[fork].SignedBeaconBlock.serialize(block);

        expect(getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized(config, blockBytes)).toBe(blobCount);
      });
    }
  }
});

describe("BeaconState ssz serialized picking", () => {
  it("getLastProcessedSlotFromBeaconStateSerialized", () => {
    const slot = 1_000_000;
    const state = ssz.phase0.BeaconState.defaultValue();
    state.latestBlockHeader.slot = slot;
    const bytes = ssz.phase0.BeaconState.serialize(state);
    expect(getLastProcessedSlotFromBeaconStateSerialized(bytes)).toBe(slot);
  });

  it("getLastProcessedSlotFromBeaconStateSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 50, 60];
    for (const size of invalidSlotDataSizes) {
      expect(getLastProcessedSlotFromBeaconStateSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getSlotFromBeaconStateSerialized", () => {
    const slot = 1_000_000;
    const state = ssz.phase0.BeaconState.defaultValue();
    state.slot = slot;
    const bytes = ssz.phase0.BeaconState.serialize(state);
    expect(getSlotFromBeaconStateSerialized(bytes)).toBe(slot);
  });

  it("getSlotFromBeaconStateSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 20, 39, 40, 47];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromBeaconStateSerialized(Buffer.alloc(size))).toBeNull();
    }
  });
});

function phase0SingleAttestationFromValues(
  slot: Slot,
  blockRoot: RootHex,
  targetEpoch: Epoch,
  targetRoot: RootHex
): phase0.Attestation {
  const attestation = ssz.phase0.Attestation.defaultValue();
  attestation.data.slot = slot;
  attestation.data.beaconBlockRoot = fromHex(blockRoot);
  attestation.data.target.epoch = targetEpoch;
  attestation.data.target.root = fromHex(targetRoot);
  return attestation;
}

function electraSingleAttestationFromValues(
  slot: Slot,
  committeeIndex: CommitteeIndex,
  attesterIndex: ValidatorIndex,
  blockRoot: RootHex,
  targetEpoch: Epoch,
  targetRoot: RootHex
): electra.SingleAttestation {
  const attestation = ssz.electra.SingleAttestation.defaultValue();
  attestation.data.slot = slot;
  attestation.data.beaconBlockRoot = fromHex(blockRoot);
  attestation.data.target.epoch = targetEpoch;
  attestation.data.target.root = fromHex(targetRoot);
  attestation.committeeIndex = committeeIndex;
  attestation.attesterIndex = attesterIndex;
  return attestation;
}

function phase0SignedAggregateAndProofFromValues(
  slot: Slot,
  blockRoot: RootHex,
  targetEpoch: Epoch,
  targetRoot: RootHex
): phase0.SignedAggregateAndProof {
  const signedAggregateAndProof = ssz.phase0.SignedAggregateAndProof.defaultValue();
  signedAggregateAndProof.message.aggregate.data.slot = slot;
  signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = fromHex(blockRoot);
  signedAggregateAndProof.message.aggregate.data.target.epoch = targetEpoch;
  signedAggregateAndProof.message.aggregate.data.target.root = fromHex(targetRoot);
  return signedAggregateAndProof;
}

function electraSignedAggregateAndProofFromValues(
  slot: Slot,
  blockRoot: RootHex,
  targetEpoch: Epoch,
  targetRoot: RootHex
): electra.SignedAggregateAndProof {
  const signedAggregateAndProof = ssz.electra.SignedAggregateAndProof.defaultValue();
  signedAggregateAndProof.message.aggregate.data.slot = slot;
  signedAggregateAndProof.message.aggregate.data.beaconBlockRoot = fromHex(blockRoot);
  signedAggregateAndProof.message.aggregate.data.target.epoch = targetEpoch;
  signedAggregateAndProof.message.aggregate.data.target.root = fromHex(targetRoot);
  signedAggregateAndProof.message.aggregate.committeeBits = BitArray.fromSingleBit(MAX_COMMITTEES_PER_SLOT, 1);
  return signedAggregateAndProof;
}

function signedBeaconBlockFromValues(slot: Slot): phase0.SignedBeaconBlock {
  const signedBeaconBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
  signedBeaconBlock.message.slot = slot;
  return signedBeaconBlock;
}

describe("SignedExecutionPayloadEnvelope SSZ serialized picking", () => {
  const testCases: {slot: Slot; blockRoot: RootHex}[] = [
    {slot: 0, blockRoot: "0x" + "00".repeat(32)},
    {slot: 1_000_000, blockRoot: "0x" + "aa".repeat(32)},
    {slot: 4_294_967_295, blockRoot: "0x" + "ff".repeat(32)}, // max uint32
  ];

  for (const {slot, blockRoot} of testCases) {
    it(`slot=${slot}`, () => {
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      envelope.message.payload.slotNumber = slot;
      envelope.message.beaconBlockRoot = fromHex(blockRoot);
      const bytes = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);

      expect(getSlotFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(slot);
      expect(getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(blockRoot);
    });
  }

  it("getSlotFromExecutionPayloadEnvelopeSerialized - invalid data", () => {
    // slotNumber is at offset 712 within the serialized payload (alpha.6: parentBeaconBlockRoot
    // shifted the envelope fixed portion to 80), need at least 720 bytes
    const invalidSizes = [0, 50, 100, 719];
    for (const size of invalidSizes) {
      expect(getSlotFromExecutionPayloadEnvelopeSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized - invalid data", () => {
    // Block root is at offset 116, need at least 148 bytes
    const invalidSizes = [0, 50, 100, 147];
    for (const size of invalidSizes) {
      expect(getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  for (const count of [0, 1, 3, 1000]) {
    it(`getTransactionCountFromExecutionPayloadEnvelopeSerialized - ${count} transactions`, () => {
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      envelope.message.payload.extraData = new Uint8Array(5);
      envelope.message.payload.transactions = SerializedList.fromArray(
        Array.from({length: count}, (_, i) => new Uint8Array(i + 1))
      );
      const bytes = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);

      expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(count);
    });
  }

  it("getTransactionCountFromExecutionPayloadEnvelopeSerialized - invalid data", () => {
    // withdrawals offset is at offset 688, need at least 692 bytes
    const invalidSizes = [0, 100, 691];
    for (const size of invalidSizes) {
      expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(Buffer.alloc(size))).toBeNull();
    }

    const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    envelope.message.payload.transactions = SerializedList.fromArray([new Uint8Array(1), new Uint8Array(1)]);
    const bytes = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const transactionsOffset = view.getUint32(684, true);
    const transactionsStart = 180 + transactionsOffset;

    const firstOffsetNotAligned = Uint8Array.from(bytes);
    new DataView(firstOffsetNotAligned.buffer).setUint32(transactionsStart, 6, true);
    expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(firstOffsetNotAligned)).toBeNull();

    const firstOffsetPastList = Uint8Array.from(bytes);
    new DataView(firstOffsetPastList.buffer).setUint32(transactionsStart, 400, true);
    expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(firstOffsetPastList)).toBeNull();

    const transactionsAfterWithdrawals = Uint8Array.from(bytes);
    new DataView(transactionsAfterWithdrawals.buffer).setUint32(684, transactionsOffset + 100, true);
    expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(transactionsAfterWithdrawals)).toBeNull();
  });
});

describe("DataColumnSidecar SSZ serialized picking (fork-aware)", () => {
  describe("Fulu (pre-Gloas)", () => {
    const testCases: {slot: Slot}[] = [{slot: 0}, {slot: 500_000}, {slot: 4_294_967_295}];

    for (const {slot} of testCases) {
      it(`slot=${slot}`, () => {
        const sidecar = ssz.fulu.DataColumnSidecar.defaultValue();
        sidecar.signedBlockHeader.message.slot = slot;
        const bytes = ssz.fulu.DataColumnSidecar.serialize(sidecar);

        expect(getSlotFromDataColumnSidecarSerialized(bytes, ForkName.fulu)).toBe(slot);
      });
    }

    it("getSlotFromDataColumnSidecarSerialized - invalid data", () => {
      // Slot is at offset 20 for pre-Gloas, need at least 28 bytes
      const invalidSizes = [0, 10, 27];
      for (const size of invalidSizes) {
        expect(getSlotFromDataColumnSidecarSerialized(Buffer.alloc(size), ForkName.fulu)).toBeNull();
      }
    });
  });

  describe("Gloas", () => {
    const testCases: {slot: Slot; blockRoot: RootHex}[] = [
      {slot: 0, blockRoot: "0x" + "00".repeat(32)},
      {slot: 600_000, blockRoot: "0x" + "bb".repeat(32)},
      {slot: 4_294_967_295, blockRoot: "0x" + "ff".repeat(32)},
    ];

    for (const {slot, blockRoot} of testCases) {
      it(`slot=${slot}`, () => {
        const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
        sidecar.slot = slot;
        sidecar.beaconBlockRoot = fromHex(blockRoot);
        const bytes = ssz.gloas.DataColumnSidecar.serialize(sidecar);

        expect(getSlotFromDataColumnSidecarSerialized(bytes, ForkName.gloas)).toBe(slot);
        expect(getBeaconBlockRootFromDataColumnSidecarSerialized(bytes)).toBe(blockRoot);
      });
    }

    it("getSlotFromDataColumnSidecarSerialized - invalid data", () => {
      // Slot is at offset 16 for Gloas, need at least 24 bytes
      const invalidSizes = [0, 10, 23];
      for (const size of invalidSizes) {
        expect(getSlotFromDataColumnSidecarSerialized(Buffer.alloc(size), ForkName.gloas)).toBeNull();
      }
    });

    it("getBeaconBlockRootFromDataColumnSidecarSerialized - invalid data", () => {
      // Block root is at offset 24 for Gloas, need at least 56 bytes
      const invalidSizes = [0, 20, 55];
      for (const size of invalidSizes) {
        expect(getBeaconBlockRootFromDataColumnSidecarSerialized(Buffer.alloc(size))).toBeNull();
      }
    });
  });
});

describe("PayloadAttestationMessage SSZ serialized picking", () => {
  const testCases = [
    ssz.gloas.PayloadAttestationMessage.defaultValue(),
    payloadAttestationMessageFromValues(1_000_000, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
  ];

  for (const [i, msg] of testCases.entries()) {
    it(`payloadAttestationMessage ${i}`, () => {
      const bytes = ssz.gloas.PayloadAttestationMessage.serialize(msg);

      expect(getSlotFromPayloadAttestationMessageSerialized(bytes)).toBe(msg.data.slot);
      expect(getBlockRootFromPayloadAttestationMessageSerialized(bytes)).toBe(toRootHex(msg.data.beaconBlockRoot));
      expect(getPayloadPresentFromPayloadAttestationMessageSerialized(bytes)).toBe(msg.data.payloadPresent);
    });
  }

  it("getPayloadPresentFromPayloadAttestationMessageSerialized - true/false", () => {
    const msg = ssz.gloas.PayloadAttestationMessage.defaultValue();
    msg.data.payloadPresent = true;
    expect(
      getPayloadPresentFromPayloadAttestationMessageSerialized(ssz.gloas.PayloadAttestationMessage.serialize(msg))
    ).toBe(true);
    msg.data.payloadPresent = false;
    expect(
      getPayloadPresentFromPayloadAttestationMessageSerialized(ssz.gloas.PayloadAttestationMessage.serialize(msg))
    ).toBe(false);
  });

  it("getSlotFromPayloadAttestationMessageSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 20, 47];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromPayloadAttestationMessageSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getBlockRootFromPayloadAttestationMessageSerialized - invalid data", () => {
    const invalidBlockRootDataSizes = [0, 4, 39];
    for (const size of invalidBlockRootDataSizes) {
      expect(getBlockRootFromPayloadAttestationMessageSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getPayloadPresentFromPayloadAttestationMessageSerialized - invalid data", () => {
    for (const size of [0, 20, 47]) {
      expect(getPayloadPresentFromPayloadAttestationMessageSerialized(Buffer.alloc(size))).toBeNull();
    }
  });
});

describe("SyncCommitteeMessage SSZ serialized picking", () => {
  const testCases = [
    ssz.altair.SyncCommitteeMessage.defaultValue(),
    {
      ...ssz.altair.SyncCommitteeMessage.defaultValue(),
      slot: 1_000_000,
      beaconBlockRoot: fromHex("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      validatorIndex: 123_456,
    },
  ];

  for (const [i, msg] of testCases.entries()) {
    it(`syncCommitteeMessage ${i}`, () => {
      const bytes = ssz.altair.SyncCommitteeMessage.serialize(msg);

      expect(getSlotFromSyncCommitteeMessageSerialized(bytes)).toBe(msg.slot);
      expect(getBlockRootFromSyncCommitteeMessageSerialized(bytes)).toBe(toRootHex(msg.beaconBlockRoot));
    });
  }

  it("getSlotFromSyncCommitteeMessageSerialized - invalid data", () => {
    for (const size of [0, 4, 7]) {
      expect(getSlotFromSyncCommitteeMessageSerialized(Buffer.alloc(size)), `size ${size}`).toBeNull();
    }
  });

  it("getBlockRootFromSyncCommitteeMessageSerialized - invalid data", () => {
    for (const size of [0, 8, 39]) {
      expect(getBlockRootFromSyncCommitteeMessageSerialized(Buffer.alloc(size)), `size ${size}`).toBeNull();
    }
  });
});

describe("SignedContributionAndProof SSZ serialized picking", () => {
  const withValues = ssz.altair.SignedContributionAndProof.defaultValue();
  withValues.message.aggregatorIndex = 654_321;
  withValues.message.contribution.slot = 1_000_000;
  withValues.message.contribution.beaconBlockRoot = fromHex(
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  );
  withValues.message.contribution.subcommitteeIndex = 3;
  const testCases = [ssz.altair.SignedContributionAndProof.defaultValue(), withValues];

  for (const [i, signedContributionAndProof] of testCases.entries()) {
    it(`signedContributionAndProof ${i}`, () => {
      const bytes = ssz.altair.SignedContributionAndProof.serialize(signedContributionAndProof);
      const {contribution} = signedContributionAndProof.message;

      expect(getSlotFromSignedContributionAndProofSerialized(bytes)).toBe(contribution.slot);
      expect(getBlockRootFromSignedContributionAndProofSerialized(bytes)).toBe(toRootHex(contribution.beaconBlockRoot));
    });
  }

  it("getSlotFromSignedContributionAndProofSerialized - invalid data", () => {
    for (const size of [0, 8, 15]) {
      expect(getSlotFromSignedContributionAndProofSerialized(Buffer.alloc(size)), `size ${size}`).toBeNull();
    }
  });

  it("getBlockRootFromSignedContributionAndProofSerialized - invalid data", () => {
    for (const size of [0, 16, 47]) {
      expect(getBlockRootFromSignedContributionAndProofSerialized(Buffer.alloc(size)), `size ${size}`).toBeNull();
    }
  });
});

describe("SignedExecutionPayloadBid SSZ serialized picking", () => {
  const testCases = [
    ssz.gloas.SignedExecutionPayloadBid.defaultValue(),
    signedExecutionPayloadBidFromValues(1_000_000),
  ];

  for (const [i, bid] of testCases.entries()) {
    it(`signedExecutionPayloadBid ${i}`, () => {
      const bytes = ssz.gloas.SignedExecutionPayloadBid.serialize(bid);

      expect(getSlotFromSignedExecutionPayloadBidSerialized(bytes)).toBe(bid.message.slot);
      expect(getParentBlockHashFromSignedExecutionPayloadBidSerialized(bytes)).toBe(toHex(bid.message.parentBlockHash));
      expect(getParentBlockRootFromSignedExecutionPayloadBidSerialized(bytes)).toBe(toHex(bid.message.parentBlockRoot));
    });
  }

  it("getSlotFromSignedExecutionPayloadBidSerialized - invalid data", () => {
    const invalidSlotDataSizes = [0, 100, 271];
    for (const size of invalidSlotDataSizes) {
      expect(getSlotFromSignedExecutionPayloadBidSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getParentBlockHashFromSignedExecutionPayloadBidSerialized - invalid data", () => {
    for (const size of [0, 99, 131]) {
      expect(getParentBlockHashFromSignedExecutionPayloadBidSerialized(Buffer.alloc(size))).toBeNull();
    }
  });

  it("getParentBlockRootFromSignedExecutionPayloadBidSerialized - invalid data", () => {
    for (const size of [0, 99, 163]) {
      expect(getParentBlockRootFromSignedExecutionPayloadBidSerialized(Buffer.alloc(size))).toBeNull();
    }
  });
});

function payloadAttestationMessageFromValues(slot: Slot, blockRoot: RootHex): gloas.PayloadAttestationMessage {
  const msg = ssz.gloas.PayloadAttestationMessage.defaultValue();
  msg.data.slot = slot;
  msg.data.beaconBlockRoot = fromHex(blockRoot);
  return msg;
}

function signedExecutionPayloadBidFromValues(slot: Slot): gloas.SignedExecutionPayloadBid {
  const bid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
  bid.message.slot = slot;
  bid.message.parentBlockHash = Buffer.alloc(32, 0xaa);
  bid.message.parentBlockRoot = Buffer.alloc(32, 0xbb);
  return bid;
}

describe("izar SSZ serialized picking", () => {
  const xmssSignature = new Uint8Array(XMSS_SIGNATURE_SIZE).fill(0xcc);

  it("SingleAttestation carries a leanXMSS signature", () => {
    const attestation = ssz.izar.SingleAttestation.defaultValue();
    attestation.committeeIndex = 3;
    attestation.attesterIndex = 1_000;
    attestation.data.slot = 4_000_000;
    attestation.data.index = 1;
    attestation.data.beaconBlockRoot = Buffer.alloc(32, 0xaa);
    attestation.signature = xmssSignature;
    const bytes = ssz.izar.SingleAttestation.serialize(attestation);
    const fork = ForkName.izar;

    expect(getSlotFromSingleAttestationSerialized(fork, bytes)).toBe(attestation.data.slot);
    expect(getCommitteeIndexFromSingleAttestationSerialized(fork, bytes)).toBe(attestation.committeeIndex);
    expect(getDataIndexFromSingleAttestationSerialized(fork, bytes)).toBe(attestation.data.index);
    expect(getAttesterIndexFromSingleAttestationSerialized(fork, bytes)).toBe(attestation.attesterIndex);
    expect(getBlockRootFromSingleAttestationSerialized(fork, bytes)).toBe(toRootHex(attestation.data.beaconBlockRoot));
    expect(getAttDataFromSingleAttestationSerialized(fork, bytes)).toBe(
      Buffer.from(ssz.phase0.AttestationData.serialize(attestation.data)).toString("base64")
    );
    expect(getSignatureFromSingleAttestationSerialized(fork, bytes)).toEqual(attestation.signature);
    expect(getSlotFromBeaconAttestationSerialized(fork, bytes)).toBe(attestation.data.slot);
    expect(getBlockRootFromBeaconAttestationSerialized(fork, bytes)).toBe(toRootHex(attestation.data.beaconBlockRoot));

    // The size of the other fork's SingleAttestation is rejected
    const electraBytes = ssz.electra.SingleAttestation.serialize(ssz.electra.SingleAttestation.defaultValue());
    expect(getSlotFromSingleAttestationSerialized(fork, electraBytes)).toBeNull();
    expect(getSignatureFromSingleAttestationSerialized(fork, electraBytes)).toBeNull();
    expect(getSlotFromSingleAttestationSerialized(ForkName.heze, bytes)).toBeNull();
    expect(getSignatureFromSingleAttestationSerialized(ForkName.heze, bytes)).toBeNull();
  });

  it("SignedBeaconBlock reads the message offset", () => {
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1_000_000;
    block.message.parentRoot = new Uint8Array(32).fill(0xbb);
    block.message.body.signedExecutionPayloadBid.message.parentBlockHash = Buffer.alloc(32, 0xaa);
    block.message.body.proposerSlashings.push(ssz.izar.ProposerSlashing.defaultValue());
    block.signature = xmssSignature;
    const bytes = ssz.izar.SignedBeaconBlock.serialize(block);

    expect(getSlotFromSignedBeaconBlockSerialized(bytes)).toBe(block.message.slot);
    expect(getParentRootFromSignedBeaconBlockSerialized(bytes)).toBe(toRootHex(block.message.parentRoot));
    expect(getParentBlockHashFromGloasSignedBeaconBlockSerialized(bytes, ForkName.izar)).toBe(
      toHex(block.message.body.signedExecutionPayloadBid.message.parentBlockHash)
    );
    expect(getParentRootFromSignedBlock(bytes)).toEqual(block.message.parentRoot);

    const messageOffset = 4 + XMSS_SIGNATURE_SIZE;
    expect(getSlotFromSignedBeaconBlockSerialized(bytes.subarray(0, messageOffset + 7))).toBeNull();
    expect(getParentRootFromSignedBeaconBlockSerialized(bytes.subarray(0, messageOffset + 47))).toBeNull();
    // An offset that is neither the BLS nor the leanXMSS one is rejected
    const badOffset = Uint8Array.from(bytes);
    new DataView(badOffset.buffer).setUint32(0, messageOffset - 8, true);
    expect(getSlotFromSignedBeaconBlockSerialized(badOffset)).toBeNull();
  });

  it("SignedBeaconBlock blob count", () => {
    const config = createChainForkConfig({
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
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = [new Uint8Array(48), new Uint8Array(48)];
    block.signature = xmssSignature;

    expect(
      getBlobKzgCommitmentsCountFromSignedBeaconBlockSerialized(config, ssz.izar.SignedBeaconBlock.serialize(block))
    ).toBe(2);
  });

  it("SignedExecutionPayloadBid reads the message offset", () => {
    const bid = ssz.izar.SignedExecutionPayloadBid.defaultValue();
    bid.message.slot = 1_000_000;
    bid.message.parentBlockHash = Buffer.alloc(32, 0xaa);
    bid.message.parentBlockRoot = Buffer.alloc(32, 0xbb);
    bid.signature = xmssSignature;
    const bytes = ssz.izar.SignedExecutionPayloadBid.serialize(bid);

    expect(getSlotFromSignedExecutionPayloadBidSerialized(bytes)).toBe(bid.message.slot);
    expect(getParentBlockHashFromSignedExecutionPayloadBidSerialized(bytes)).toBe(toHex(bid.message.parentBlockHash));
    expect(getParentBlockRootFromSignedExecutionPayloadBidSerialized(bytes)).toBe(toHex(bid.message.parentBlockRoot));
    expect(getSlotFromSignedExecutionPayloadBidSerialized(bytes.subarray(0, 4 + XMSS_SIGNATURE_SIZE + 171))).toBeNull();
  });

  it("SignedExecutionPayloadEnvelope reads the message offset", () => {
    const envelope = ssz.izar.SignedExecutionPayloadEnvelope.defaultValue();
    envelope.message.payload.slotNumber = 1_000_000;
    envelope.message.beaconBlockRoot = Buffer.alloc(32, 0xaa);
    envelope.message.payload.extraData = new Uint8Array(5);
    envelope.message.payload.transactions = SerializedList.fromArray([new Uint8Array(1), new Uint8Array(2)]);
    envelope.signature = xmssSignature;
    const bytes = ssz.izar.SignedExecutionPayloadEnvelope.serialize(envelope);

    expect(getSlotFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(envelope.message.payload.slotNumber);
    expect(getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(
      toRootHex(envelope.message.beaconBlockRoot)
    );
    expect(getTransactionCountFromExecutionPayloadEnvelopeSerialized(bytes)).toBe(2);
    expect(getSlotFromExecutionPayloadEnvelopeSerialized(bytes.subarray(0, 4 + XMSS_SIGNATURE_SIZE + 619))).toBeNull();
  });

  it("PayloadAttestationMessage keeps its fields before the signature", () => {
    const message = ssz.izar.PayloadAttestationMessage.defaultValue();
    message.data.slot = 1_000_000;
    message.data.beaconBlockRoot = Buffer.alloc(32, 0xaa);
    message.data.payloadPresent = true;
    message.signature = xmssSignature;
    const bytes = ssz.izar.PayloadAttestationMessage.serialize(message);

    expect(getSlotFromPayloadAttestationMessageSerialized(bytes)).toBe(message.data.slot);
    expect(getBlockRootFromPayloadAttestationMessageSerialized(bytes)).toBe(toRootHex(message.data.beaconBlockRoot));
    expect(getPayloadPresentFromPayloadAttestationMessageSerialized(bytes)).toBe(true);
  });
});
