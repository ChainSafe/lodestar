import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ExecutionStatus, ProtoBlock} from "@lodestar/fork-choice";
import {ForkName, MAX_SEED_LOOKAHEAD, SLOTS_PER_EPOCH} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputNoData, BlockInputPreData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {ImportBlockOpts} from "../../../../src/chain/blocks/types.js";
import {verifyBlocksInEpoch} from "../../../../src/chain/blocks/verifyBlock.js";
import {verifyBlocksExecutionPayload} from "../../../../src/chain/blocks/verifyBlocksExecutionPayloads.js";
import {verifyBlocksSignatures} from "../../../../src/chain/blocks/verifyBlocksSignatures.js";
import {verifyBlocksStateTransitionOnly} from "../../../../src/chain/blocks/verifyBlocksStateTransitionOnly.js";
import {BlockError, BlockErrorCode} from "../../../../src/chain/errors/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/seenBlockProposers.js";
import {QueueError, QueueErrorCode} from "../../../../src/util/queue/index.js";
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

  describe("first block without a cached pre-state", () => {
    const config = createBeaconConfig({...configDef, ELECTRA_FORK_EPOCH: 0}, Buffer.alloc(32));
    const knownProposer = 0;
    const unknownProposer = 1;
    const slotAfterLookahead = (MAX_SEED_LOOKAHEAD + 1) * SLOTS_PER_EPOCH;
    const head = generateProtoBlock({slot: 0, blockRoot: "0xaa"});
    const otherBlock = generateProtoBlock({slot: 0, blockRoot: "0xbb"});

    function verifyBlock({
      slot = SLOTS_PER_EPOCH,
      proposerIndex = knownProposer,
      parentBlock = head,
      isValidSignature = true,
      preState = null,
      opts = {},
    }: {
      slot?: number;
      proposerIndex?: number;
      parentBlock?: ProtoBlock;
      isValidSignature?: boolean;
      preState?: IBeaconStateView | null;
      opts?: ImportBlockOpts;
    }) {
      const chain = getMockedBeaconChain({config});
      Object.defineProperty(chain, "pubkeyCache", {value: {size: 1}});
      chain.forkChoice.getHead.mockReturnValue(head);
      chain.regen.getPreStateSync.mockReturnValue(preState);
      chain.regen.getPreState.mockRejectedValue(new Error("stop after regen"));
      chain.bls.verifySignatureSets.mockResolvedValue(isValidSignature);
      const block = ssz.electra.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      block.message.proposerIndex = proposerIndex;
      const blockInput = BlockInputPreData.createFromBlock({
        block,
        blockRootHex: toRootHex(ssz.electra.BeaconBlock.hashTreeRoot(block.message)),
        forkName: ForkName.electra,
        daOutOfRange: true,
        source: BlockInputSource.byRange,
        seenTimestampSec: 0,
      });
      return {chain, result: verifyBlocksInEpoch.call(chain, parentBlock, [blockInput], null, opts)};
    }

    it.each([
      {name: "invalid signature", args: {isValidSignature: false}},
      {name: "unknown proposer", args: {proposerIndex: unknownProposer}},
      {
        name: "unknown proposer after a long gap, not on top of our head",
        args: {proposerIndex: unknownProposer, slot: slotAfterLookahead, parentBlock: otherBlock},
      },
    ])("rejects the block without regenerating a state: $name", async ({args}) => {
      const {chain, result} = verifyBlock(args);
      await expect(result).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_SIGNATURE, state: null}});
      expect(chain.regen.getPreState).not.toHaveBeenCalled();
    });

    it.each([
      {name: "valid signature", args: {}, signatureChecks: 1},
      {
        name: "unknown proposer after a long gap on top of our head",
        args: {proposerIndex: unknownProposer, slot: slotAfterLookahead},
        signatureChecks: 0,
      },
      {name: "proposer signature already verified", args: {opts: {validProposerSignature: true}}, signatureChecks: 0},
      {name: "cached pre-state", args: {preState: {} as IBeaconStateView}, signatureChecks: 0},
    ])("continues with the pre-state: $name", async ({args, signatureChecks}) => {
      const {chain, result} = verifyBlock(args);
      await expect(result).rejects.toMatchObject({type: {code: BlockErrorCode.PRESTATE_MISSING}});
      expect(chain.bls.verifySignatureSets).toHaveBeenCalledTimes(signatureChecks);
    });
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
    const indexedAttestationsByBlock = [[ssz.gloas.IndexedAttestation.defaultValue()]];
    vi.mocked(verifyBlocksSignatures).mockResolvedValue({verifySignaturesTime: 0, indexedAttestationsByBlock});

    const result = await verifyBlocksInEpoch.call(
      chain,
      generateProtoBlock({slot: 0}),
      [blockInput],
      new Map([[block.message.slot, payloadInput]]),
      {verifyOnly: true}
    );

    expect(result.indexedAttestationsByBlock).toBe(indexedAttestationsByBlock);
    expect(chain.shufflingCache.processState).not.toHaveBeenCalled();
    expect(chain.shufflingCache.getIndexedAttestation).not.toHaveBeenCalled();
    expect(result.blockDAStatuses).toEqual([DataAvailabilityStatus.NotRequired]);
    expect(result.payloadDAStatuses).toEqual(
      new Map(expectedPayloadDA === undefined ? [] : [[block.message.slot, expectedPayloadDA]])
    );
  });

  describe("block for which the signature sets cannot be built", () => {
    const signaturesError = new Error("cannot build signature sets");

    beforeEach(() => {
      vi.mocked(verifyBlocksSignatures).mockRejectedValue(signaturesError);
    });

    /** The attestation of the block refers to an unknown committee */
    function verifyBlock(): Promise<unknown> {
      const chain = getMockedBeaconChain();
      const block = ssz.electra.SignedBeaconBlock.defaultValue();
      block.message.slot = 1;
      const attestation = ssz.electra.Attestation.defaultValue();
      attestation.committeeBits.set(0, true);
      block.message.body.attestations = [attestation];
      const blockInput = BlockInputPreData.createFromBlock({
        block,
        blockRootHex: toRootHex(ssz.electra.BeaconBlock.hashTreeRoot(block.message)),
        forkName: ForkName.electra,
        daOutOfRange: true,
        source: BlockInputSource.byRoot,
        seenTimestampSec: 0,
      });
      chain.regen.getPreState.mockResolvedValue({
        slot: 0,
        isStateValidatorsNodesPopulated: () => true,
        getShufflingDecisionRoot: () => toRootHex(Buffer.alloc(32)),
        getShufflingAtEpoch: () => ({committees: [[]], committeesPerSlot: 0}),
      } as unknown as IBeaconStateView);
      return verifyBlocksInEpoch.call(chain, generateProtoBlock({slot: 0}), [blockInput], null, {
        skipVerifyExecutionPayload: true,
      });
    }

    it.each([
      {name: "verifying the signatures throws a generic error", useActual: false},
      {name: "an attestation refers to an unknown committee", useActual: true},
    ])("reports the state transition error if $name", async ({useActual}) => {
      if (useActual) {
        const actual = await vi.importActual<typeof import("../../../../src/chain/blocks/verifyBlocksSignatures.js")>(
          "../../../../src/chain/blocks/verifyBlocksSignatures.js"
        );
        vi.mocked(verifyBlocksSignatures).mockImplementation(actual.verifyBlocksSignatures);
      }
      const stateTransitionError = new BlockError(ssz.electra.SignedBeaconBlock.defaultValue(), {
        code: BlockErrorCode.PER_BLOCK_PROCESSING_ERROR,
        blockRoot: "0x1234",
        error: new Error("invalid operation"),
      });
      vi.mocked(verifyBlocksStateTransitionOnly).mockImplementation(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        throw stateTransitionError;
      });
      await expect(verifyBlock()).rejects.toBe(stateTransitionError);
    });

    it("does not wait for the state transition if the verifier is closing", async () => {
      vi.mocked(verifyBlocksStateTransitionOnly).mockReturnValue(new Promise(() => {}));
      const aborted = new QueueError({code: QueueErrorCode.QUEUE_ABORTED});
      vi.mocked(verifyBlocksSignatures).mockRejectedValue(aborted);
      await expect(verifyBlock()).rejects.toBe(aborted);
    });

    it("does not blame the block if the state transition succeeds", async () => {
      vi.mocked(verifyBlocksStateTransitionOnly).mockResolvedValue({
        postStates: [],
        proposerBalanceDeltas: [],
        verifyStateTime: 0,
      });
      await expect(verifyBlock()).rejects.toBe(signaturesError);
    });
  });
});
