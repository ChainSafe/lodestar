import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName} from "@lodestar/params";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {ErrorAborted, toRootHex} from "@lodestar/utils";
import {BlockInputNoData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource, IBlockInput} from "../../../../src/chain/blocks/blockInput/types.js";
import {importBlock} from "../../../../src/chain/blocks/importBlock.js";
import {
  PayloadError,
  PayloadErrorCode,
  importExecutionPayload,
} from "../../../../src/chain/blocks/importExecutionPayload.js";
import {BlockProcessor, processBlocks} from "../../../../src/chain/blocks/index.js";
import {PayloadEnvelopeInput} from "../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {AttestationImportOpt} from "../../../../src/chain/blocks/types.js";
import {assertLinearChainSegment} from "../../../../src/chain/blocks/utils/chainSegment.js";
import {verifyBlocksInEpoch} from "../../../../src/chain/blocks/verifyBlock.js";
import {verifyBlocksSanityChecks} from "../../../../src/chain/blocks/verifyBlocksSanityChecks.js";
import type {BeaconChain} from "../../../../src/chain/chain.js";
import {BlockError, BlockErrorCode, BlockGossipError, GossipAction} from "../../../../src/chain/errors/index.js";
import {
  ClEvent,
  ClTelemetry,
  OrbitEvent,
  OrbitTelemetry,
  TelemetryRecord,
  TelemetrySession,
  getBlockObject,
} from "../../../../src/chain/pq/telemetry/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/seenBlockProposers.js";
import {ExecutionPayloadStatus} from "../../../../src/execution/engine/interface.js";
import {QueueError, QueueErrorCode} from "../../../../src/util/queue/index.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {MockBlockInput} from "../../../utils/blockInput.js";
import {generateProtoBlock} from "../../../utils/typeGenerator.js";

vi.mock("../../../../src/chain/blocks/importBlock.js", async (importActual) => {
  const actual = await importActual<typeof import("../../../../src/chain/blocks/importBlock.js")>();
  return {...actual, importBlock: vi.fn()};
});
vi.mock("../../../../src/chain/blocks/importExecutionPayload.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../src/chain/blocks/importExecutionPayload.js")>();
  return {...mod, importExecutionPayload: vi.fn()};
});
vi.mock("../../../../src/chain/blocks/utils/chainSegment.js");
vi.mock("../../../../src/chain/blocks/verifyBlock.js");
vi.mock("../../../../src/chain/blocks/verifyBlocksSanityChecks.js");

describe("chain / blocks / processBlocks", () => {
  const slot = 1;
  const proposerIndex = 2;
  const config = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
  });
  let chain: MockedBeaconChain;
  let seenBlockProposers: SeenBlockProposers;
  let blockInput: MockBlockInput;

  beforeEach(() => {
    vi.clearAllMocks();

    chain = getMockedBeaconChain({config});
    seenBlockProposers = new SeenBlockProposers();
    Object.defineProperty(chain, "seenBlockProposers", {value: seenBlockProposers});

    const block = ssz.deneb.SignedBeaconBlock.defaultValue();
    block.message.slot = slot;
    block.message.proposerIndex = proposerIndex;
    const blockRoot = toRootHex(ssz.deneb.BeaconBlock.hashTreeRoot(block.message));
    blockInput = new MockBlockInput({forkName: ForkName.deneb, slot, blockRootHex: blockRoot});
    blockInput.block = block;

    vi.mocked(verifyBlocksSanityChecks).mockReturnValue({
      relevantBlocks: [blockInput],
      parentSlots: [slot - 1],
      parentBlock: generateProtoBlock({slot: slot - 1}),
    });
    vi.mocked(assertLinearChainSegment).mockReturnValue({warnings: null});
    vi.mocked(importBlock).mockResolvedValue(undefined);
  });

  it("does not mark a proposal as known when execution verification aborts", async () => {
    const block = blockInput.getBlock();
    const execError = new BlockError(block, {
      code: BlockErrorCode.EXECUTION_ENGINE_ERROR,
      execStatus: ExecutionPayloadStatus.ELERROR,
      errorMessage: "test execution error",
    });
    vi.mocked(verifyBlocksInEpoch).mockImplementation(async () => {
      seenBlockProposers.observeBlockRoot(
        slot,
        proposerIndex,
        blockInput.blockRootHex,
        ssz.phase0.SignedBeaconBlockHeader.defaultValue()
      );
      return {
        postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
        proposerBalanceDeltas: [0],
        segmentExecStatus: {execAborted: {blockIndex: 0, execError}},
        blockDAStatuses: [DataAvailabilityStatus.Available],
        payloadDAStatuses: new Map(),
        indexedAttestationsByBlock: [[]],
      };
    });

    await expect(processBlocks.call(chain, [blockInput], null, {})).rejects.toBe(execError);

    expect(seenBlockProposers.hasBlockRoot(slot, proposerIndex, blockInput.blockRootHex)).toBe(true);
    expect(seenBlockProposers.isKnown(slot, proposerIndex)).toBe(false);
    expect(importBlock).not.toHaveBeenCalled();
  });

  it("marks a proposal as known after execution verification succeeds", async () => {
    vi.mocked(verifyBlocksInEpoch).mockImplementation(async () => {
      seenBlockProposers.observeBlockRoot(
        slot,
        proposerIndex,
        blockInput.blockRootHex,
        ssz.phase0.SignedBeaconBlockHeader.defaultValue()
      );
      return {
        postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
        proposerBalanceDeltas: [0],
        segmentExecStatus: {
          execAborted: null,
          executionStatuses: [ExecutionStatus.Valid],
          executionTime: 0,
        },
        blockDAStatuses: [DataAvailabilityStatus.Available],
        payloadDAStatuses: new Map(),
        indexedAttestationsByBlock: [[]],
      };
    });

    await processBlocks.call(chain, [blockInput], null, {});

    expect(seenBlockProposers.isKnown(slot, proposerIndex)).toBe(true);
    expect(importBlock).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "stamps the block with the fractional import time when opts carry no seen timestamp",
      opts: {},
      expected: 12.75,
    },
    {name: "prefers the seen timestamp passed in opts", opts: {seenTimestampSec: 3.5}, expected: 3.5},
  ])("$name", async ({opts, expected}) => {
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(12_750);
    vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
      postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
      proposerBalanceDeltas: [0],
      segmentExecStatus: {
        execAborted: null,
        executionStatuses: [ExecutionStatus.Valid],
        executionTime: 0,
      },
      blockDAStatuses: [DataAvailabilityStatus.Available],
      payloadDAStatuses: new Map(),
      indexedAttestationsByBlock: [[]],
    });

    try {
      await processBlocks.call(chain, [blockInput], null, opts);
    } finally {
      dateNow.mockRestore();
    }

    expect(importBlock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({seenTimestampSec: expected}), opts);
  });

  it.each([
    {name: "imports a DA-verified payload inline after its block", envelopeBeforeDa: true},
    {name: "does not import an envelope received after the DA verification snapshot", envelopeBeforeDa: false},
  ])("$name", async ({envelopeBeforeDa}) => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    chain = getMockedBeaconChain({config: gloasConfig});
    Object.defineProperty(chain, "seenBlockProposers", {value: seenBlockProposers});
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = slot;
    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
    const blockRootHex = toRootHex(blockRoot);
    const gloasBlockInput = BlockInputNoData.createFromBlock({
      block,
      blockRootHex,
      forkName: ForkName.gloas,
      daOutOfRange: false,
      source: BlockInputSource.byRange,
      seenTimestampSec: 0,
    });
    const payloadInput = PayloadEnvelopeInput.createFromBlock({
      block,
      blockRootHex,
      forkName: ForkName.gloas,
      sampledColumns: [0],
      custodyColumns: [0],
      daOutOfRange: false,
      source: PayloadEnvelopeInputSource.byRange,
      seenTimestampSec: 0,
    });
    const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    envelope.message.beaconBlockRoot = blockRoot;
    if (envelopeBeforeDa) {
      payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 1});
    }

    vi.mocked(verifyBlocksSanityChecks).mockReturnValue({
      relevantBlocks: [gloasBlockInput],
      parentSlots: [slot - 1],
      parentBlock: generateProtoBlock({slot: slot - 1}),
    });
    vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
      postStates: [{forkName: ForkName.gloas} as IBeaconStateView],
      proposerBalanceDeltas: [0],
      segmentExecStatus: {
        execAborted: null,
        executionStatuses: [ExecutionStatus.Valid],
        executionTime: 0,
      },
      blockDAStatuses: [DataAvailabilityStatus.NotRequired],
      payloadDAStatuses: new Map(envelopeBeforeDa ? [[slot, DataAvailabilityStatus.NotRequired]] : []),
      indexedAttestationsByBlock: [[]],
    });
    vi.mocked(importBlock).mockImplementationOnce(async () => {
      expect(payloadInput.hasPayloadEnvelope()).toBe(envelopeBeforeDa);
      if (!envelopeBeforeDa) {
        payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 2});
      }
    });
    vi.mocked(importExecutionPayload).mockResolvedValue(undefined);

    await processBlocks.call(chain, [gloasBlockInput], new Map([[slot, payloadInput]]), {});

    expect(payloadInput.isComplete()).toBe(true);
    expect(importBlock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({blockInput: gloasBlockInput}), {});
    if (envelopeBeforeDa) {
      expect(importExecutionPayload).toHaveBeenCalledExactlyOnceWith(payloadInput, DataAvailabilityStatus.NotRequired, {
        validSignature: false,
      });
      expect(vi.mocked(importBlock).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(importExecutionPayload).mock.invocationCallOrder[0]
      );
    } else {
      expect(importExecutionPayload).not.toHaveBeenCalled();
    }
  });

  it.each([
    {name: "does not import orphaned payload envelopes when attestations are not imported", skipAttestations: true},
    {
      name: "imports orphaned payload envelopes when attestations are imported, weight decides",
      skipAttestations: false,
    },
  ])("$name", async ({skipAttestations}) => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    chain = getMockedBeaconChain({config: gloasConfig});
    Object.defineProperty(chain, "seenBlockProposers", {value: seenBlockProposers});
    // parent's payload was orphaned, the block builds on the parent's EMPTY variant but peers still serve the envelope
    const parent = payloadInputFor(slot - 1);
    const current = payloadInputFor(slot);

    vi.mocked(verifyBlocksSanityChecks).mockReturnValue({
      relevantBlocks: [current.blockInput],
      parentSlots: [slot - 1],
      parentBlock: generateProtoBlock({slot: slot - 1}),
    });
    vi.mocked(assertLinearChainSegment).mockReturnValue({
      warnings: [{slot: slot - 1, payloadEnvelopeInput: parent.payloadInput}],
    });
    vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
      postStates: [{forkName: ForkName.gloas} as IBeaconStateView],
      proposerBalanceDeltas: [0],
      segmentExecStatus: {
        execAborted: null,
        executionStatuses: [ExecutionStatus.Valid],
        executionTime: 0,
      },
      blockDAStatuses: [DataAvailabilityStatus.NotRequired],
      payloadDAStatuses: new Map([[slot, DataAvailabilityStatus.NotRequired]]),
      indexedAttestationsByBlock: [[]],
    });
    vi.mocked(importExecutionPayload).mockResolvedValue(undefined);

    const payloadEnvelopes = new Map([
      [slot - 1, parent.payloadInput],
      [slot, current.payloadInput],
    ]);
    await processBlocks.call(
      chain,
      [current.blockInput],
      payloadEnvelopes,
      skipAttestations ? {importAttestations: AttestationImportOpt.Skip} : {}
    );

    const envelopesForDa = vi.mocked(verifyBlocksInEpoch).mock.calls[0][2];
    if (skipAttestations) {
      expect([...(envelopesForDa?.keys() ?? [])]).toEqual([slot]);
      expect(importExecutionPayload).toHaveBeenCalledExactlyOnceWith(
        current.payloadInput,
        DataAvailabilityStatus.NotRequired,
        {validSignature: false}
      );
      expect(chain.seenPayloadEnvelopeInputCache.remove).toHaveBeenCalledExactlyOnceWith(
        parent.payloadInput.blockRootHex
      );
    } else {
      expect([...(envelopesForDa?.keys() ?? [])]).toEqual([slot - 1, slot]);
      expect(chain.seenPayloadEnvelopeInputCache.remove).not.toHaveBeenCalled();
    }
    // the batch's own map is left untouched, range sync still owns it
    expect(payloadEnvelopes.size).toBe(2);
  });

  it.each([
    {
      name: "imports the envelope of a known block that has no FULL variant when all blocks are known",
      headOnEmpty: false,
      skipAttestations: true,
    },
    {
      name: "does not import the envelope of a known block if the head built on its EMPTY variant",
      headOnEmpty: true,
      skipAttestations: true,
    },
    {
      name: "imports the envelope of a known block whose EMPTY variant the head built on when attestations are imported",
      headOnEmpty: true,
      skipAttestations: false,
    },
  ])("$name", async ({headOnEmpty, skipAttestations}) => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    chain = getMockedBeaconChain({config: gloasConfig});
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = slot;
    const blockRoot = ssz.gloas.BeaconBlock.hashTreeRoot(block.message);
    const blockRootHex = toRootHex(blockRoot);
    const gloasBlockInput = BlockInputNoData.createFromBlock({
      block,
      blockRootHex,
      forkName: ForkName.gloas,
      daOutOfRange: false,
      source: BlockInputSource.byRange,
      seenTimestampSec: 0,
    });
    const payloadInput = PayloadEnvelopeInput.createFromBlock({
      block,
      blockRootHex,
      forkName: ForkName.gloas,
      sampledColumns: [0],
      custodyColumns: [0],
      daOutOfRange: false,
      source: PayloadEnvelopeInputSource.byRange,
      seenTimestampSec: 0,
    });
    const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    envelope.message.beaconBlockRoot = blockRoot;
    payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 1});

    // block already imported (PENDING payload), batch only re-delivers it together with its envelope
    vi.mocked(verifyBlocksSanityChecks).mockReturnValue({relevantBlocks: [], parentSlots: [], parentBlock: null});
    vi.spyOn(chain.forkChoice, "hasBlockHex").mockReturnValue(true);
    vi.spyOn(chain.forkChoice, "getBlockHexAndBlockHash").mockReturnValue(null);
    vi.spyOn(chain.forkChoice, "getHead").mockReturnValue(
      headOnEmpty
        ? generateProtoBlock({slot: slot + 1, parentRoot: blockRootHex})
        : generateProtoBlock({slot, blockRoot: blockRootHex})
    );
    // not part of the automocked ForkChoice
    Object.defineProperty(chain.forkChoice, "isDescendant", {value: vi.fn(() => headOnEmpty)});
    vi.mocked(importExecutionPayload).mockResolvedValue(undefined);

    const result = await processBlocks.call(
      chain,
      [gloasBlockInput],
      new Map([[slot, payloadInput]]),
      skipAttestations ? {importAttestations: AttestationImportOpt.Skip} : {}
    );

    expect(verifyBlocksInEpoch).not.toHaveBeenCalled();
    expect(importBlock).not.toHaveBeenCalled();
    if (headOnEmpty && skipAttestations) {
      expect(importExecutionPayload).not.toHaveBeenCalled();
      expect(chain.seenPayloadEnvelopeInputCache.remove).toHaveBeenCalledExactlyOnceWith(blockRootHex);
      expect(chain.recomputeForkChoiceHead).not.toHaveBeenCalled();
      // the skipped orphaned envelope is returned so range sync can log the serving peer/client
      expect(result).toEqual({orphaned: [{slot, payloadEnvelopeInput: payloadInput}], skipped: true});
    } else {
      expect(importExecutionPayload).toHaveBeenCalledExactlyOnceWith(payloadInput, DataAvailabilityStatus.NotRequired, {
        validSignature: false,
      });
      expect(chain.seenPayloadEnvelopeInputCache.remove).not.toHaveBeenCalled();
      expect(chain.recomputeForkChoiceHead).toHaveBeenCalledOnce();
      expect(result).toEqual({orphaned: [], skipped: false});
    }
  });

  it.each([
    {name: "all blocks are known", allBlocksKnown: true},
    {name: "a new block follows the anchor", allBlocksKnown: false},
  ])("does not import payload envelopes of blocks before an unfinalized anchor if $name", async ({allBlocksKnown}) => {
    const gloasConfig = createChainForkConfig({...config, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0});
    chain = getMockedBeaconChain({config: gloasConfig});
    Object.defineProperty(chain, "seenBlockProposers", {value: seenBlockProposers});
    Object.defineProperty(chain, "anchorStateLatestBlockSlot", {value: slot});
    const ancestor = payloadInputFor(slot - 1);
    const anchor = payloadInputFor(slot);
    const child = payloadInputFor(slot + 1);
    const segment = allBlocksKnown ? [ancestor, anchor] : [ancestor, anchor, child];

    // fork choice knows the ancestor without its payload, like the anchor
    vi.spyOn(chain.forkChoice, "hasBlockHex").mockReturnValue(true);
    vi.spyOn(chain.forkChoice, "getBlockHexAndBlockHash").mockReturnValue(null);
    vi.spyOn(chain.forkChoice, "getHead").mockReturnValue(
      generateProtoBlock({slot, blockRoot: anchor.blockInput.blockRootHex})
    );
    Object.defineProperty(chain.forkChoice, "isDescendant", {value: vi.fn(() => false)});
    vi.mocked(verifyBlocksSanityChecks).mockReturnValue(
      allBlocksKnown
        ? {relevantBlocks: [], parentSlots: [], parentBlock: null}
        : {relevantBlocks: [child.blockInput], parentSlots: [slot], parentBlock: generateProtoBlock({slot})}
    );
    vi.mocked(verifyBlocksInEpoch).mockImplementation(async (_parentBlock, _blocks, payloadEnvelopes) => ({
      postStates: [{forkName: ForkName.gloas} as IBeaconStateView],
      proposerBalanceDeltas: [0],
      segmentExecStatus: {
        execAborted: null,
        executionStatuses: [ExecutionStatus.Valid],
        executionTime: 0,
      },
      blockDAStatuses: [DataAvailabilityStatus.NotRequired],
      payloadDAStatuses: new Map(
        Array.from(payloadEnvelopes?.keys() ?? []).map((slot) => [slot, DataAvailabilityStatus.NotRequired])
      ),
      indexedAttestationsByBlock: [[]],
    }));
    vi.mocked(importExecutionPayload).mockResolvedValue(undefined);

    const payloadEnvelopes = new Map(segment.map(({payloadInput}) => [payloadInput.slot, payloadInput]));
    await processBlocks.call(
      chain,
      segment.map(({blockInput}) => blockInput),
      payloadEnvelopes,
      {}
    );

    expect(vi.mocked(importExecutionPayload).mock.calls.map(([payloadInput]) => payloadInput.slot)).toEqual(
      allBlocksKnown ? [slot] : [slot, slot + 1]
    );
    expect(chain.seenPayloadEnvelopeInputCache.remove).toHaveBeenCalledExactlyOnceWith(
      ancestor.payloadInput.blockRootHex
    );
    // the batch's own map is left untouched, range sync still owns it
    expect(payloadEnvelopes.size).toBe(segment.length);
  });

  // The gloas payload import throws a PayloadError. Range sync relies on it arriving intact so it can
  // read the INVALID/ERROR code and decide peer attribution — getBlockOrPayloadError must pass it
  // through, not flatten it into a generic BEACON_CHAIN_ERROR. (The origin is mocked here; what matters
  // is that a PayloadError raised anywhere in the pipeline is re-thrown unwrapped.)
  it("re-throws a PayloadError unwrapped, without flattening it into BEACON_CHAIN_ERROR", async () => {
    const payloadInput = {slot: 1, blockRootHex: "0x1234"} as unknown as PayloadEnvelopeInput;
    const payloadError = new PayloadError(payloadInput, {
      code: PayloadErrorCode.EXECUTION_ENGINE_INVALID,
      execStatus: ExecutionPayloadStatus.INVALID,
      errorMessage: "bad payload",
    });
    vi.mocked(verifyBlocksInEpoch).mockRejectedValue(payloadError);

    await expect(processBlocks.call(chain, [blockInput], null, {})).rejects.toBe(payloadError);
  });

  describe("telemetry of the imports that fail", () => {
    let records: TelemetryRecord[];
    let session: TelemetrySession;

    beforeEach(() => {
      records = [];
      session = new TelemetrySession(
        {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
        () => ({export: (record) => void records.push(record), close: async () => {}}),
        null,
        testLogger()
      );
      // The family measures the blocks of slots from gloas on
      const gloasConfig = createBeaconConfig(
        {
          ...configDef,
          ALTAIR_FORK_EPOCH: 0,
          BELLATRIX_FORK_EPOCH: 0,
          CAPELLA_FORK_EPOCH: 0,
          DENEB_FORK_EPOCH: 0,
          ELECTRA_FORK_EPOCH: 0,
          FULU_FORK_EPOCH: 0,
          GLOAS_FORK_EPOCH: 0,
        },
        Buffer.alloc(32)
      );
      const cl = new ClTelemetry(
        gloasConfig,
        {deploymentRef: "test", clientCommit: "test", genesisTime: 0, slotDurationMs: 12_000, getCurrentSlot: () => 0},
        session
      );
      Object.defineProperty(chain, "clTelemetry", {value: cl});
      return async () => session.close();
    });

    function stages(): [string, unknown, unknown][] {
      return records
        .filter((record) => record.event_name === ClEvent.objectStage)
        .map(({data}) => [data.stage as string, data.outcome, data.reason]);
    }

    it("records the failed import of a block at the return of its processing", async () => {
      const error = new BlockError(blockInput.getBlock(), {code: BlockErrorCode.KNOWN_BAD_BLOCK});
      vi.mocked(verifyBlocksInEpoch).mockRejectedValue(error);
      await expect(processBlocks.call(chain, [blockInput], null, {})).rejects.toBe(error);
      expect(stages()).toEqual([["import", "error", "invalid_object"]]);
    });

    it("records a block whose processing is aborted as cancelled, and none already in fork choice", async () => {
      const known = new MockBlockInput({forkName: ForkName.deneb, slot, blockRootHex: "0xknown"});
      known.block = blockInput.getBlock();
      vi.mocked(verifyBlocksSanityChecks).mockReturnValue({
        relevantBlocks: [blockInput, known],
        parentSlots: [slot - 1, slot - 1],
        parentBlock: generateProtoBlock({slot: slot - 1}),
      });
      chain.forkChoice.hasBlockHex.mockImplementation((root) => root === "0xknown");
      vi.mocked(verifyBlocksInEpoch).mockRejectedValue(new ErrorAborted("verification"));
      await expect(processBlocks.call(chain, [blockInput, known], null, {})).resolves.toEqual({
        orphaned: [],
        skipped: false,
      });
      expect(stages()).toEqual([["import", "cancelled", "cancelled"]]);
    });

    it("records any throw of the import of an envelope of a segment, and not a wait for its data", async () => {
      const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      const payloadInput = {
        slot,
        blockRootHex: "0x1234",
        hasPayloadEnvelope: () => true,
        getPayloadEnvelope: () => envelope,
        isComplete: () => true,
      } as unknown as PayloadEnvelopeInput;
      chain.forkChoice.hasBlockHex.mockReturnValue(true);
      // not part of the automocked ForkChoice
      const hasPayloadHexUnsafe = vi.fn().mockReturnValue(false);
      Object.defineProperty(chain.forkChoice, "hasPayloadHexUnsafe", {value: hasPayloadHexUnsafe});
      const unavailable = new PayloadError(payloadInput, {code: PayloadErrorCode.DATA_UNAVAILABLE});
      vi.mocked(verifyBlocksInEpoch).mockRejectedValueOnce(unavailable);
      await expect(processBlocks.call(chain, [blockInput], new Map([[slot, payloadInput]]), {})).rejects.toBe(
        unavailable
      );

      vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
        postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
        proposerBalanceDeltas: [0],
        segmentExecStatus: {execAborted: null, executionStatuses: [ExecutionStatus.Valid], executionTime: 0},
        blockDAStatuses: [DataAvailabilityStatus.Available],
        payloadDAStatuses: new Map([[slot, DataAvailabilityStatus.NotRequired]]),
        indexedAttestationsByBlock: [[]],
      });
      for (const error of [
        new PayloadError(payloadInput, {code: PayloadErrorCode.INVALID_SIGNATURE}),
        // The wait for room in the write queue
        new QueueError({code: QueueErrorCode.QUEUE_MAX_LENGTH}),
        new QueueError({code: QueueErrorCode.QUEUE_ABORTED}),
        Error("unmapped fork choice error"),
      ]) {
        vi.mocked(importExecutionPayload).mockRejectedValueOnce(error);
        await processBlocks.call(chain, [blockInput], new Map([[slot, payloadInput]]), {}).catch(() => {});
      }
      // A step after fork choice took the payload threw
      hasPayloadHexUnsafe.mockReturnValueOnce(true);
      vi.mocked(importExecutionPayload).mockRejectedValueOnce(Error("head"));
      await processBlocks.call(chain, [blockInput], new Map([[slot, payloadInput]]), {}).catch(() => {});

      expect(stages()).toEqual([
        ["import", "error", "invalid_object"],
        ["import", "error", "other"],
        ["import", "cancelled", "cancelled"],
        ["import", "error", "other"],
      ]);
    });

    it("records the job sync gives a block left to it as a retry of the gossip attempt that deferred it", async () => {
      const cl = chain.clTelemetry as ClTelemetry;
      const bytes = new Uint8Array(8);
      const block = blockInput.getBlock();
      cl.received("beacon_block", "/eth2/00000000/beacon_block/ssz_snappy", `0x${"ab".repeat(20)}`, bytes);
      cl.attempt(bytes)?.onRefused(
        new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"}),
        block
      );
      vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
        postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
        proposerBalanceDeltas: [0],
        segmentExecStatus: {execAborted: null, executionStatuses: [ExecutionStatus.Valid], executionTime: 0},
        blockDAStatuses: [DataAvailabilityStatus.Available],
        payloadDAStatuses: new Map(),
        indexedAttestationsByBlock: [[]],
      });
      let ownerAtImport: unknown;
      vi.mocked(importBlock).mockImplementation(async () => {
        ownerAtImport = cl.relatedAttempt(block);
      });

      const processor = new BlockProcessor(chain as unknown as BeaconChain, null, {}, new AbortController().signal);
      await processor.processBlocksJob([blockInput], null);

      const [deferred, retry] = records
        .filter((record) => record.event_name === ClEvent.objectProcessed)
        .map(({data}) => data);
      expect(deferred).toMatchObject({outcome: "deferred", reason: "unknown_parent"});
      expect(retry).toMatchObject({outcome: "accepted", receipt: deferred.receipt, admission: {outcome: "accepted"}});
      const points = [
        retry.submitted,
        (retry.admission as {at: unknown}).at,
        retry.validation_started,
        retry.validation_finished,
      ];
      const monos = points.map((point) => BigInt((point as {mono_ns: string}).mono_ns));
      expect(monos).toEqual([...monos].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      // The import that follows belongs to the retry
      expect(ownerAtImport).toEqual(retry.attempt);
    });

    it("keeps each of two overlapping jobs of a block left to sync to its own retry", async () => {
      const cl = chain.clTelemetry as ClTelemetry;
      const bytes = new Uint8Array(8);
      const block = blockInput.getBlock();
      cl.received("beacon_block", "/eth2/00000000/beacon_block/ssz_snappy", `0x${"ab".repeat(20)}`, bytes);
      cl.attempt(bytes)?.onRefused(
        new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"}),
        block
      );
      vi.mocked(verifyBlocksInEpoch).mockResolvedValue({
        postStates: [{forkName: ForkName.deneb} as IBeaconStateView],
        proposerBalanceDeltas: [0],
        segmentExecStatus: {execAborted: null, executionStatuses: [ExecutionStatus.Valid], executionTime: 0},
        blockDAStatuses: [DataAvailabilityStatus.Available],
        payloadDAStatuses: new Map(),
        indexedAttestationsByBlock: [[]],
      });
      // The second job finds the block the first imported
      vi.mocked(verifyBlocksSanityChecks).mockReturnValueOnce({
        relevantBlocks: [blockInput],
        parentSlots: [slot - 1],
        parentBlock: generateProtoBlock({slot: slot - 1}),
      });
      vi.mocked(verifyBlocksSanityChecks).mockReturnValueOnce({relevantBlocks: [], parentSlots: [], parentBlock: null});
      let imported = false;
      chain.forkChoice.hasBlockHex.mockImplementation(() => imported);
      let ownerAtImport: unknown;
      vi.mocked(importBlock).mockImplementation(async () => {
        ownerAtImport = cl.relatedAttempt(block);
        imported = true;
      });

      const processor = new BlockProcessor(chain as unknown as BeaconChain, null, {}, new AbortController().signal);
      // Range sync and unknown block sync share the block input of the root
      await Promise.all([
        processor.processBlocksJob([blockInput], null),
        processor.processBlocksJob([blockInput], null),
      ]);

      const [deferred, first, second] = records
        .filter((record) => record.event_name === ClEvent.objectProcessed)
        .map(({data}) => data);
      expect(deferred).toMatchObject({outcome: "deferred", reason: "unknown_parent"});
      expect(first).toMatchObject({outcome: "accepted", receipt: deferred.receipt});
      expect(second).toMatchObject({outcome: "ignored", reason: "duplicate", receipt: deferred.receipt});
      expect(ownerAtImport).toEqual(first.attempt);
    });

    it("records the blocks of a job the queue of the processor refuses on shutdown as cancelled", async () => {
      const controller = new AbortController();
      controller.abort();
      const processor = new BlockProcessor(chain as unknown as BeaconChain, null, {}, controller.signal);
      await expect(processor.processBlocksJob([blockInput], null)).rejects.toThrow(QueueError);
      expect(stages()).toEqual([["import", "cancelled", "cancelled"]]);
    });
  });

  describe("orbit verifications of the blocks of a job", () => {
    const izarConfig = createBeaconConfig(
      {
        ...configDef,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: 0,
        IZAR_FORK_EPOCH: 0,
      },
      Buffer.alloc(32, 1)
    );
    const topic = "/eth2/00000000/beacon_block/ssz_snappy";
    let records: TelemetryRecord[];
    let cl: ClTelemetry;
    let izarInput: IBlockInput;

    beforeEach(() => {
      records = [];
      const session = new TelemetrySession(
        {nodeId: "lodestar-1", serviceName: "lodestar-bn"},
        () => ({export: (record) => void records.push(record), close: async () => {}}),
        null,
        testLogger()
      );
      const opts = {deploymentRef: "test", clientCommit: "test", genesisTime: 0, slotDurationMs: 12_000};
      cl = new ClTelemetry(izarConfig, {...opts, getCurrentSlot: () => 0}, session);
      Object.defineProperty(chain, "clTelemetry", {value: cl});
      Object.defineProperty(chain, "orbitTelemetry", {
        value: new OrbitTelemetry(izarConfig, {...opts, getCurrentSlot: () => 0}, session),
      });
      const block = ssz.izar.SignedBeaconBlock.defaultValue();
      block.message.slot = slot;
      izarInput = BlockInputNoData.createFromBlock({
        block,
        blockRootHex: toRootHex(ssz.izar.BeaconBlock.hashTreeRoot(block.message)),
        forkName: ForkName.izar,
        source: BlockInputSource.gossip,
        seenTimestampSec: 0,
        daOutOfRange: false,
      });
      vi.mocked(verifyBlocksSanityChecks).mockReturnValue({
        relevantBlocks: [izarInput],
        parentSlots: [slot - 1],
        parentBlock: generateProtoBlock({slot: slot - 1}),
      });
      vi.mocked(verifyBlocksInEpoch).mockRejectedValue(
        new BlockError(izarInput.getBlock(), {code: BlockErrorCode.KNOWN_BAD_BLOCK})
      );
      return async () => session.close();
    });

    function verifications(): Record<string, unknown>[] {
      return records.filter((record) => record.event_name === OrbitEvent.blockVerification).map(({data}) => data);
    }

    it("records none of a block skipped as known, and one an early gate ends or its unknown parent defers in a retaining caller", async () => {
      vi.mocked(verifyBlocksSanityChecks).mockReturnValueOnce({relevantBlocks: [], parentSlots: [], parentBlock: null});
      await processBlocks.call(chain, [izarInput], null, {ignoreIfKnown: true});
      expect(verifications()).toEqual([]);

      const parentRoot = toRootHex(izarInput.getBlock().message.parentRoot);
      for (const gate of [
        new BlockError(izarInput.getBlock(), {
          code: BlockErrorCode.NOT_LATER_THAN_PARENT,
          slot,
          root: izarInput.blockRootHex,
          parentSlot: slot,
        }),
        new BlockError(izarInput.getBlock(), {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot}),
        new BlockError(izarInput.getBlock(), {
          code: BlockErrorCode.PARENT_PAYLOAD_UNKNOWN,
          parentRoot,
          parentBlockHash: parentRoot,
        }),
      ]) {
        for (const retainsUnknownParent of [true, false]) {
          vi.mocked(verifyBlocksSanityChecks).mockImplementationOnce(() => {
            throw gate;
          });
          await expect(processBlocks.call(chain, [izarInput], null, {retainsUnknownParent})).rejects.toBe(gate);
        }
      }
      // Range sync and gossip keep no block of an unknown parent: range sync downloads the batch again
      expect(verifications().map(({outcome, reason}) => [outcome, reason])).toEqual([
        ["not_reached", "early_gate"],
        ["not_reached", "early_gate"],
        ["not_reached", "deferred"],
        ["not_reached", "early_gate"],
        ["not_reached", "deferred"],
        ["not_reached", "early_gate"],
      ]);
    });

    it("links each verification to the CL attempt its job was pushed for", async () => {
      const processor = new BlockProcessor(chain as unknown as BeaconChain, null, {}, new AbortController().signal);
      const block = izarInput.getBlock();
      const accepted = new Uint8Array(8);
      cl.received("beacon_block", topic, `0x${"ab".repeat(20)}`, accepted);
      const gossip = cl.attempt(accepted);
      gossip?.onAccepted(block, () => getBlockObject(block.message, izarInput.blockRootHex));
      if (gossip) cl.handOver(izarInput, gossip);
      await expect(processor.processBlocksJob([izarInput], null)).rejects.toThrow();
      // Another processing of the same block, which the gossip attempt did not hand over
      await expect(processor.processBlocksJob([izarInput], null)).rejects.toThrow();
      const deferred = new Uint8Array(8);
      cl.received("beacon_block", topic, `0x${"cd".repeat(20)}`, deferred);
      cl.attempt(deferred)?.onRefused(
        new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot: "0x00"}),
        block
      );
      await expect(processor.processBlocksJob([izarInput], null)).rejects.toThrow();

      const processed = records.filter((record) => record.event_name === ClEvent.objectProcessed).map(({data}) => data);
      expect(processed.map(({outcome}) => outcome)).toEqual(["accepted", "deferred", "rejected"]);
      expect(verifications().map(({cl_processing}) => cl_processing)).toEqual([
        gossip?.ref,
        {missing: "not_exposed"},
        processed[2].attempt,
      ]);
      expect(new Set(verifications().map(({block_root}) => block_root))).toEqual(new Set([izarInput.blockRootHex]));
    });
  });

  // Contrast: a plain error (not a Block/Payload error) IS wrapped, which is why the passthrough above
  // has to be selective.
  it("wraps a non-Block/Payload error into BEACON_CHAIN_ERROR", async () => {
    const internalError = new Error("regen boom");
    vi.mocked(verifyBlocksInEpoch).mockRejectedValue(internalError);

    const err = await processBlocks.call(chain, [blockInput], null, {}).then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(BlockError);
    expect((err as BlockError).type.code).toBe(BlockErrorCode.BEACON_CHAIN_ERROR);
  });
});

function payloadInputFor(blockSlot: number): {blockInput: BlockInputNoData; payloadInput: PayloadEnvelopeInput} {
  const block = ssz.gloas.SignedBeaconBlock.defaultValue();
  block.message.slot = blockSlot;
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
    block,
    blockRootHex,
    forkName: ForkName.gloas,
    sampledColumns: [0],
    custodyColumns: [0],
    daOutOfRange: false,
    source: PayloadEnvelopeInputSource.byRange,
    seenTimestampSec: 0,
  });
  const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  envelope.message.beaconBlockRoot = blockRoot;
  payloadInput.addPayloadEnvelope({envelope, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 1});
  return {blockInput, payloadInput};
}
