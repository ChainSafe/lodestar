import {beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {DataAvailabilityStatus, EpochShuffling, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputNoData, BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {verifyBlocksInEpoch} from "../../../../src/chain/blocks/verifyBlock.js";
import {verifyBlocksExecutionPayload} from "../../../../src/chain/blocks/verifyBlocksExecutionPayloads.js";
import {verifyBlocksSignatures} from "../../../../src/chain/blocks/verifyBlocksSignatures.js";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {ClEvent, ClTelemetry, TelemetryRecord, TelemetrySession} from "../../../../src/chain/pq/telemetry/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/seenBlockProposers.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

vi.mock("../../../../src/chain/blocks/verifyBlocksExecutionPayloads.js");
vi.mock("../../../../src/chain/blocks/verifyBlocksSignatures.js");
vi.mock("../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js");

describe("chain / blocks / verifyBlocksInEpoch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("checks even later Gloas blocks of a segment for attester slashings before BLS verification", async () => {
    const config = createChainForkConfig({
      ...configDef,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      ATTESTER_SLASHINGS_DISABLED_EPOCH: 0,
    });
    const chain = getMockedBeaconChain({config});
    chain.opts.rejectAttesterSlashings = true;
    const blocks = [1, 2].map((slot) => {
      const block = ssz.gloas.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      if (slot === 2) {
        block.message.body.attesterSlashings = [ssz.gloas.AttesterSlashing.defaultValue()];
      }
      return BlockInputNoData.createFromBlock({
        block,
        blockRootHex: toRootHex(ssz.gloas.BeaconBlock.hashTreeRoot(block.message)),
        forkName: ForkName.gloas,
        daOutOfRange: false,
        source: BlockInputSource.byRange,
        seenTimestampSec: 0,
      });
    });
    await expect(
      verifyBlocksInEpoch.call(chain, generateProtoBlock({slot: 0}), blocks, null, {})
    ).rejects.toMatchObject({
      type: {code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED},
      signedBlock: blocks[1].getBlock(),
    });
    expect(chain.regen.getPreState).not.toHaveBeenCalled();
    expect(verifyBlocksSignatures).not.toHaveBeenCalled();
  });

  it("does not reject attester slashings before Gloas", async () => {
    const chain = getMockedBeaconChain();
    chain.opts.rejectAttesterSlashings = true;
    const block = ssz.electra.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.body.attesterSlashings = [ssz.electra.AttesterSlashing.defaultValue()];
    const blockInput = BlockInputPreData.createFromBlock({
      block,
      blockRootHex: toRootHex(ssz.electra.BeaconBlock.hashTreeRoot(block.message)),
      forkName: ForkName.electra,
      daOutOfRange: true,
      source: BlockInputSource.byRange,
      seenTimestampSec: 0,
    });
    await expect(
      verifyBlocksInEpoch.call(chain, generateProtoBlock({slot: 0}), [blockInput], null, {})
    ).rejects.not.toMatchObject({type: {code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED}});
    expect(chain.regen.getPreState).toHaveBeenCalled();
  });

  it.each([
    {
      name: "does not verify DA for an empty Gloas payload slot",
      hasEnvelope: false,
      blobCount: 0,
      expectedPayloadDA: undefined,
    },
    {
      name: "verifies DA for a received Gloas payload envelope without blobs",
      hasEnvelope: true,
      blobCount: 0,
      expectedPayloadDA: DataAvailabilityStatus.NotRequired,
    },
    {
      name: "verifies DA for a received Gloas payload envelope with sampled columns",
      hasEnvelope: true,
      blobCount: 1,
      expectedPayloadDA: DataAvailabilityStatus.Available,
    },
  ])("$name", async ({hasEnvelope, blobCount, expectedPayloadDA}) => {
    const config = createChainForkConfig({...configDef, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    const chain = getMockedBeaconChain({config});
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = Array.from({length: blobCount}, () =>
      Buffer.alloc(48, 0x77)
    );
    const attestation = ssz.gloas.Attestation.defaultValue();
    attestation.committeeBits.set(0, true);
    attestation.aggregationBits = BitArray.fromBoolArray([true, false, true]);
    block.message.body.attestations = [attestation];
    const shuffling: EpochShuffling = {
      epoch: 0,
      activeIndices: Uint32Array.from([10, 20, 30]),
      shuffling: Uint32Array.from([30, 20, 10]),
      committees: [[Uint32Array.from([30, 20, 10])]],
      committeesPerSlot: 1,
    };
    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
    const blockRootHex = toRootHex(blockRoot);
    const blockInput = BlockInputNoData.createFromBlock({
      block,
      blockRootHex,
      forkName: ForkName.gloas,
      daOutOfRange: false,
      source: BlockInputSource.byRange,
      seenTimestampSec: 0,
    });

    const payloadInput = PayloadEnvelopeInput.createFromBlock({
      blockRootHex,
      block,
      forkName: ForkName.gloas,
      sampledColumns: [0],
      custodyColumns: [0],
      seenTimestampSec: 0,
      source: PayloadEnvelopeInputSource.byRange,
      daOutOfRange: false,
    });
    if (hasEnvelope) {
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      envelope.message.beaconBlockRoot = blockRoot;
      payloadInput.addPayloadEnvelope({
        envelope,
        source: PayloadEnvelopeInputSource.byRange,
        seenTimestampSec: 1,
      });
    }
    if (blobCount > 0) {
      payloadInput.addColumn({
        columnSidecar: ssz.gloas.DataColumnSidecar.defaultValue(),
        source: PayloadEnvelopeInputSource.byRange,
        seenTimestampSec: 2,
      });
    }
    expect(payloadInput.hasPayloadEnvelope()).toBe(hasEnvelope);
    expect(payloadInput.hasAllData()).toBe(true);

    const preState = {
      slot: 0,
      isStateValidatorsNodesPopulated: () => true,
      getShufflingDecisionRoot: () => toRootHex(Buffer.alloc(32)),
      getShufflingAtEpoch: () => shuffling,
    } as unknown as IBeaconStateView;
    chain.regen.getPreState.mockResolvedValue(preState);
    Object.defineProperty(chain, "seenBlockProposers", {value: new SeenBlockProposers()});
    vi.mocked(verifyBlocksExecutionPayload).mockResolvedValue({
      execAborted: null,
      executionStatuses: [ExecutionStatus.Syncing],
      executionTime: 0,
    });
    vi.mocked(verifyBlocksStateTransitionOnly).mockResolvedValue({
      postStates: [preState],
      proposerBalanceDeltas: [0],
      verifyStateTime: 0,
    });
    vi.mocked(verifyBlocksSignatures).mockResolvedValue({verifySignaturesTime: 0});

    const records: TelemetryRecord[] = [];
    const session = new TelemetrySession(
      {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
      () => ({export: (record) => void records.push(record), close: async () => {}}),
      null,
      testLogger()
    );
    const cl = new ClTelemetry(
      createBeaconConfig(config, Buffer.alloc(32)),
      {deploymentRef: "test", clientCommit: "test", genesisTime: 0, slotDurationMs: 12_000, getCurrentSlot: () => 0},
      session
    );
    Object.defineProperty(chain, "clTelemetry", {value: cl});

    const result = await verifyBlocksInEpoch.call(
      chain,
      generateProtoBlock({slot: 0}),
      [blockInput],
      new Map([[block.message.slot, payloadInput]]),
      {verifyOnly: true}
    );
    await session.close();
    // Range sync decides on the data of each envelope it imports
    expect(
      records
        .filter((record) => record.event_name === ClEvent.objectStage)
        .map(({data}) => [data.stage, data.outcome, data.reason])
    ).toEqual(hasEnvelope ? [["data_availability", "success", "none"]] : []);

    expect(result.indexedAttestationsByBlock).toEqual([
      [{data: attestation.data, signature: attestation.signature, attestingIndices: [30, 10]}],
    ]);
    expect(chain.shufflingCache.processState).not.toHaveBeenCalled();
    expect(chain.shufflingCache.getIndexedAttestation).not.toHaveBeenCalled();
    expect(result.blockDAStatuses).toEqual([DataAvailabilityStatus.NotRequired]);
    expect(result.payloadDAStatuses).toEqual(
      new Map(expectedPayloadDA === undefined ? [] : [[block.message.slot, expectedPayloadDA]])
    );
  });
});
