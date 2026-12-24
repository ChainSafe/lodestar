import fs from "node:fs";
import Ajv2020Pkg from "ajv/dist/2020.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {createBeaconConfig, defaultChainConfig} from "@lodestar/config";
import {IForkChoice} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {
  ForkName,
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK,
  XMSS_SIGNATURE_SIZE,
} from "@lodestar/params";
import {AttestationSignatureStats, IBeaconStateView, StateTransitionOpts} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {ErrorAborted} from "@lodestar/utils";
import {BlockInputNoData, BlockInputSource} from "../../../../../src/chain/blocks/blockInput/index.js";
import {verifyBlocksInEpoch} from "../../../../../src/chain/blocks/verifyBlock.js";
import {BlockError, BlockErrorCode} from "../../../../../src/chain/errors/index.js";
import {IzarAttestationPool} from "../../../../../src/chain/opPools/izarAttestationPool.js";
import {
  ClEvent,
  ClTelemetry,
  OrbitEvent,
  OrbitTelemetry,
  TelemetryRecord,
  TelemetrySession,
  getBlockObject,
  toLogAttributes,
} from "../../../../../src/chain/pq/telemetry/index.js";
import {BlockType, produceCommonBlockBody} from "../../../../../src/chain/produceBlock/produceBlockBody.js";
import {ExecutionPayloadStatus} from "../../../../../src/execution/engine/interface.js";
import {QueueError, QueueErrorCode} from "../../../../../src/util/queue/index.js";
import {SerializedCache} from "../../../../../src/util/serializedCache.js";
import {getMockedBeaconChain} from "../../../../mocks/mockedBeaconChain.js";
import {generateProtoBlock} from "../../../../utils/typeGenerator.js";

const ajv = new Ajv2020Pkg.default({allErrors: true, strict: false});
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const validate = ajv.compile(
  JSON.parse(fs.readFileSync(new URL("../../../../fixtures/pqTelemetry/orbit.schema.json", import.meta.url), "utf8"))
);
const config = createBeaconConfig(
  {
    ...defaultChainConfig,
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
const opts = {
  deploymentRef: "run-1/nodes.json",
  clientCommit: "test",
  genesisTime: 1800000000,
  slotDurationMs: 12000,
  getCurrentSlot: () => 1,
};
const parentRoot = `0x${"11".repeat(32)}`;
const root = `0x${"22".repeat(32)}`;
const justified = {epoch: 0, root: new Uint8Array(32)};
const forkChoice = {} as IForkChoice;
const state = {
  slot: 1,
  epoch: 0,
  currentJustifiedCheckpoint: justified,
  previousJustifiedCheckpoint: justified,
  forkName: ForkName.izar,
  getBeaconProposer: () => 7,
  getAttestingSet: () => ({orbit: [2]}),
  getCurrentEpochParticipation: (index: number) => (index === 3 ? 1 : 0),
  getShufflingAtEpoch: () => ({committeesPerSlot: 1, committees: [[Uint32Array.from([1, 2, 3])]]}),
  isStateValidatorsNodesPopulated: () => true,
  getShufflingDecisionRoot: () => parentRoot,
} as unknown as IBeaconStateView;

describe("Orbit beacon node events", () => {
  let session: TelemetrySession;
  let orbit: OrbitTelemetry;
  let records: TelemetryRecord[];
  beforeEach(() => {
    records = [];
    session = new TelemetrySession(
      {nodeId: "bn-1", serviceName: "lodestar-bn"},
      () => ({export: (record) => records.push(record), close: async () => {}}),
      null,
      testLogger()
    );
    orbit = new OrbitTelemetry(config, opts, session);
  });
  afterEach(async () => {
    await session.close();
    for (const record of records.filter((r) => r.event_name.startsWith("eth.orbit."))) {
      expect(validate(record), JSON.stringify(validate.errors)).toBe(true);
      if (record.event_name !== OrbitEvent.context)
        expect(record.data.closed, record.event_name).toMatchObject({
          at: {unix_ns: record.timestamp_unix_ns, process_id: session.processId},
        });
    }
  });

  it("starts the counters of the observations it can lose at zero", async () => {
    const observationLosses = {inc: vi.fn()};
    const counted = new TelemetrySession(
      {nodeId: "bn-1", serviceName: "lodestar-bn"},
      () => ({export: () => {}, close: async () => {}}),
      {
        generated: {inc: vi.fn()},
        dropped: {inc: vi.fn()},
        exportErrors: {inc: vi.fn()},
        rejectedSubmissions: {inc: vi.fn()},
        hookFailures: {inc: vi.fn()},
        observationLosses,
      },
      testLogger()
    );
    new OrbitTelemetry(config, opts, counted);
    await counted.close();
    expect(observationLosses.inc.mock.calls).toEqual([
      [{event: OrbitEvent.proposalAttempt, reason: "capacity"}, 0],
      [{event: OrbitEvent.proposalAttempt, reason: "other"}, 0],
      [{event: OrbitEvent.blockVerification, reason: "capacity"}, 0],
    ]);
  });

  it("counts orbit attesters the orbit cap excludes as eligible", () => {
    // Core 0..99, orbit 100..(100 + cap + 71): more orbit attesters than the orbit cap allows
    const orbitCount = MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK + 72;
    const committee = Uint32Array.from({length: 100 + orbitCount}, (_, i) => i);
    const orbitMembers = Array.from({length: orbitCount}, (_, i) => 100 + i);
    const capState = {
      ...state,
      getAttestingSet: () => ({orbit: orbitMembers}),
      getCurrentEpochParticipation: () => 0,
      getShufflingAtEpoch: () => ({committeesPerSlot: 1, committees: [[committee]]}),
    } as unknown as IBeaconStateView;
    const pool = new IzarAttestationPool();
    for (const attesterIndex of committee) {
      const vote = ssz.izar.SingleAttestation.defaultValue();
      vote.attesterIndex = attesterIndex;
      pool.add(vote, root);
    }
    const proposal = orbit.proposal(1, parentRoot, () => 6);
    proposal?.setProposer(capState);
    const build = proposal?.build();
    const packing = proposal?.startPacking();
    pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, capState, [], packing?.budget);
    packing?.finish(true);
    build?.close(root);
    const attempt = records.find((r) => r.event_name === OrbitEvent.proposalAttempt);
    expect(attempt?.data).toMatchObject({
      packing: {
        eligible: {scope: "snapshot", core: 100, orbit: orbitCount},
        selected: {core: 100, orbit: MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK},
      },
    });
  });

  it("counts eligibility over the examined part only once the signature cap stops the examination", () => {
    const committee = Uint32Array.from({length: MAX_ATTESTATION_SIGNATURES_PER_BLOCK + 10}, (_, i) => i);
    const capState = {
      ...state,
      getAttestingSet: () => ({orbit: []}),
      getCurrentEpochParticipation: () => 0,
      getShufflingAtEpoch: () => ({committeesPerSlot: 1, committees: [[committee]]}),
    } as unknown as IBeaconStateView;
    const pool = new IzarAttestationPool();
    for (const attesterIndex of committee) {
      const vote = ssz.izar.SingleAttestation.defaultValue();
      vote.attesterIndex = attesterIndex;
      pool.add(vote, root);
    }
    const proposal = orbit.proposal(1, parentRoot, () => 6);
    proposal?.setProposer(capState);
    const build = proposal?.build();
    const packing = proposal?.startPacking();
    pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, capState, [], packing?.budget);
    packing?.finish(true);
    build?.close(root);
    const attempt = records.find((r) => r.event_name === OrbitEvent.proposalAttempt);
    expect(attempt?.data).toMatchObject({
      packing: {
        eligible: {scope: "examined", core: MAX_ATTESTATION_SIGNATURES_PER_BLOCK, orbit: 0},
        selected: {core: MAX_ATTESTATION_SIGNATURES_PER_BLOCK, orbit: 0},
      },
    });
  });

  it("counts examined and packed signatures by epoch role and preserves the parent and budget on build failure", () => {
    const pool = new IzarAttestationPool();
    for (const attesterIndex of [1, 2, 3, 4]) {
      const vote = ssz.izar.SingleAttestation.defaultValue();
      vote.attesterIndex = attesterIndex;
      pool.add(vote, root);
    }
    const slashing = ssz.izar.AttesterSlashing.defaultValue();
    slashing.attestation1.attestingIndices = [3, 4];
    slashing.attestation2.attestingIndices = [4];
    const proposal = orbit.proposal(1, parentRoot, () => 6);
    proposal?.setProposer(state);
    const build = proposal?.build();
    const packing = proposal?.startPacking();
    const packed = pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, state, [slashing], packing?.budget);
    expect(pool.getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, state, [])).toEqual(packed);
    packing?.finish(true);
    expect(packed[0].signature).toHaveLength(2);
    build?.close();
    build?.close(root);
    expect(records.map((r) => r.event_name)).toEqual([OrbitEvent.context, OrbitEvent.proposalAttempt]);
    expect(records[0].data).toMatchObject({
      fork_digest: `0x${config.forkBoundary2ForkDigestHex(config.getForkBoundaryAtEpoch(0))}`,
      signature_limits: {
        total: MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
        orbit: MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK,
        xmss_signature_bytes: XMSS_SIGNATURE_SIZE,
      },
      hooks: {duty: {status: "not_applicable"}},
    });
    expect(records[1].data).toMatchObject({
      slot: 1,
      proposer_index: 7,
      parent_root: parentRoot,
      candidate_root: {missing: "not_reached"},
      outcome: "failed",
      packing: {
        outcome: "completed",
        eligible: {scope: "snapshot", core: 1, orbit: 1},
        selected: {core: 1, orbit: 1},
        ordinary_limit: MAX_ATTESTATION_SIGNATURES_PER_BLOCK - 3,
        attester_slashing: {selected: 3, reserved: 3},
      },
    });
    expect(toLogAttributes(records[1])).toMatchObject({
      "eth.orbit.parent_root": parentRoot,
      "error.type": "construction",
    });
  });

  it("distinguishes empty packing from a packer throw and closes a pending build at shutdown", async () => {
    const pool = new IzarAttestationPool();
    const chain = getMockedBeaconChain({config});
    Object.defineProperty(chain, "izarAttestationPool", {value: pool});
    chain.opPool.getSlashingsAndExits.mockReturnValue([[], [], [], []]);
    const produce = async () => {
      const proposal = orbit.proposal(1, parentRoot, () => 6);
      const build = proposal?.build();
      try {
        await produceCommonBlockBody.call(chain, BlockType.Full, {
          slot: 1,
          parentBlock: generateProtoBlock({slot: 0, blockRoot: parentRoot}),
          parentState: state,
          parentStateWithPayload: state,
          graffiti: Buffer.alloc(32),
          randaoReveal: ssz.izar.VRFProof.serialize(ssz.izar.VRFProof.defaultValue()),
          orbitProposal: proposal,
        });
        build?.close(root);
      } finally {
        build?.close();
      }
    };
    await produce();
    expect(records[1].data).toMatchObject({
      outcome: "built",
      candidate_root: root,
      packing: {selected: {core: 0, orbit: 0}, outcome: "completed"},
    });
    vi.spyOn(pool, "getAttestationsForBlock").mockImplementationOnce(() => {
      throw Error("packing failed");
    });
    await expect(produce()).rejects.toThrow("packing failed");
    expect(records[2].data).toMatchObject({
      outcome: "failed",
      packing: {
        outcome: "failed",
        finished: {process_id: session.processId},
        selected: {core: {missing: "not_reached"}},
      },
    });
    orbit.proposal(1, parentRoot, () => 6)?.build();
    await session.close();
    expect(records[3].data).toMatchObject({
      outcome: "cancelled",
      reason: "shutdown",
      closed: {cause: "resolved"},
      candidate_root: {missing: "not_reached"},
      packing: {outcome: "not_reached"},
    });
  });

  it("links no CL attempt that did not hand the block over, and records none of a discarded attempt", async () => {
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const input = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: root,
      forkName: ForkName.izar,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
    });
    const cl = new ClTelemetry(config, opts, session);
    const bytes = new Uint8Array(4);
    cl.received("beacon_block", "/eth2/01020304/beacon_block/ssz_snappy", `0x${"aa".repeat(20)}`, bytes);
    cl.attempt(bytes)?.onAccepted(block, () => getBlockObject(block.message, root));
    // The gossip attempt owns the import of the block, not the cause of another processing of it
    orbit.verifications([input], cl).get(input)?.close("not_reached");
    orbit.verifications([input], cl).get(input)?.discard();
    await session.close();
    const verifications = records.filter((r) => r.event_name === OrbitEvent.blockVerification);
    expect(verifications.map((r) => r.data)).toMatchObject([
      {outcome: "not_reached", reason: "early_gate", block_root: root, cl_processing: {missing: "not_exposed"}},
    ]);
  });

  it("records each build of a proposal with the packing the builds share", async () => {
    const proposal = orbit.proposal(1, parentRoot, () => 6);
    proposal?.setProposer(state);
    const engine = proposal?.build();
    const packing = proposal?.startPacking();
    new IzarAttestationPool().getAttestationsForBlock({IZAR_FORK_EPOCH: 0}, forkChoice, state, [], packing?.budget);
    packing?.finish(true);
    const bid = proposal?.build();
    const unselected = proposal?.build();
    bid?.close();
    engine?.close(root);
    const bidRoot = `0x${"33".repeat(32)}`;
    unselected?.close(bidRoot);
    await session.close();
    const attempts = records.filter((r) => r.event_name === OrbitEvent.proposalAttempt).map((r) => r.data);
    expect(attempts.map(({outcome, candidate_root}) => [outcome, candidate_root])).toEqual([
      ["failed", {missing: "not_reached"}],
      ["built", root],
      ["built", bidRoot],
    ]);
    expect(new Set(attempts.map(({attempt}) => (attempt as {id: string}).id)).size).toBe(3);
    for (const data of attempts) {
      expect(data).toMatchObject({proposer_index: 7, parent_root: parentRoot, duty: {missing: "not_exposed"}});
      expect(data.packing).toEqual(attempts[0].packing);
    }
    expect(attempts[0].packing).toMatchObject({outcome: "completed", selected: {core: 0, orbit: 0}});
  });

  it("closes a build the shutdown aborts as cancelled, and one that failed otherwise as failed", async () => {
    const proposal = orbit.proposal(1, parentRoot, () => 6);
    proposal?.build()?.fail(new ErrorAborted("produceBlock"));
    proposal?.build()?.fail(new QueueError({code: QueueErrorCode.QUEUE_ABORTED}));
    proposal?.build()?.fail(Error("no payload"));
    await session.close();
    const attempts = records.filter((r) => r.event_name === OrbitEvent.proposalAttempt).map((r) => r.data);
    expect(attempts.map(({outcome, reason}) => [outcome, reason])).toEqual([
      ["cancelled", "shutdown"],
      ["cancelled", "shutdown"],
      ["failed", "construction"],
    ]);
  });

  it("closes a verification whose job the shutdown aborts as not reached for its cancellation", async () => {
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const input = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: root,
      forkName: ForkName.izar,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
    });
    for (const error of [
      new ErrorAborted("regen"),
      new QueueError({code: QueueErrorCode.QUEUE_ABORTED}),
      new BlockError(block, {
        code: BlockErrorCode.EXECUTION_ENGINE_ERROR,
        execStatus: ExecutionPayloadStatus.UNAVAILABLE,
        errorMessage: QueueErrorCode.QUEUE_ABORTED,
      }),
      new BlockError(block, {code: BlockErrorCode.PRESTATE_MISSING, error: Error("no state")}),
    ]) {
      orbit.verifications([input], null).get(input)?.close("not_reached", null, error);
    }
    const verifications = records.filter((r) => r.event_name === OrbitEvent.blockVerification);
    expect(verifications.map((r) => [r.data.outcome, r.data.reason])).toEqual([
      ["not_reached", "cancelled"],
      ["not_reached", "cancelled"],
      ["not_reached", "cancelled"],
      ["not_reached", "early_gate"],
    ]);
  });

  it("closes a verification still open at shutdown as not reached for its cancellation", async () => {
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const input = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: root,
      forkName: ForkName.izar,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
    });
    orbit.verifications([input], null);
    await session.close();
    expect(records.at(-1)?.data).toMatchObject({
      outcome: "not_reached",
      reason: "cancelled",
      closed: {cause: "resolved"},
      cl_processing: {missing: "not_applicable"},
      counts_coverage: "not_reached",
    });
  });

  it("floors the wall clock of native points to the declared resolution, so that it orders as the monotonic one", () => {
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const input = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: root,
      forkName: ForkName.izar,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
    });
    const millisecondNs = BigInt(Date.now()) * 1_000_000n;
    const monotonicNs = process.hrtime.bigint();
    const started = {wallNs: millisecondNs + 1n, monotonicNs};
    const finished = {wallNs: millisecondNs + 999_999n, monotonicNs: monotonicNs + 1000n};
    orbit
      .verifications([input], null)
      .get(input)
      ?.close("valid", {inputSignatures: 1, freshVerifications: 1, started, finished});
    const data = records.find((r) => r.event_name === OrbitEvent.blockVerification)?.data as {
      started: {unix_ns: string};
      finished: {unix_ns: string};
      closed: {at: {unix_ns: string}};
    };
    expect([data.started.unix_ns, data.finished.unix_ns]).toEqual([String(millisecondNs), String(millisecondNs)]);
    expect(BigInt(data.finished.unix_ns) <= BigInt(data.closed.at.unix_ns)).toBe(true);
  });

  it("links only the causal CL attempt and takes the signature phase of a block attempt from the native stats", async () => {
    const chain = getMockedBeaconChain({config});
    Object.defineProperty(chain, "serializedCache", {value: new SerializedCache()});
    const block = ssz.izar.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    const att = ssz.izar.Attestation.defaultValue();
    att.committeeBits.set(0, true);
    att.aggregationBits = BitArray.fromBoolArray([true, true, false]);
    att.signature = [Buffer.alloc(XMSS_SIGNATURE_SIZE), Buffer.alloc(XMSS_SIGNATURE_SIZE)];
    block.message.body.attestations = [att];
    const input = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: root,
      forkName: ForkName.izar,
      source: BlockInputSource.gossip,
      seenTimestampSec: 0,
      daOutOfRange: false,
    });
    const cl = new ClTelemetry(config, opts, session);
    const bytes = new Uint8Array(4);
    cl.received("beacon_block", "/eth2/01020304/beacon_block/ssz_snappy", `0x${"aa".repeat(20)}`, bytes);
    const attempt = cl.attempt(bytes);
    attempt?.onSubmitted();
    attempt?.onQueued(null);
    attempt?.onDecodeStart();
    attempt?.onDecoded(() => getBlockObject(block.message, null));
    attempt?.onValidationStart();
    attempt?.onAccepted(block, () => getBlockObject(block.message, root));
    const started = {wallNs: BigInt(Date.now()) * 1_000_000n, monotonicNs: process.hrtime.bigint()};
    const finished = {wallNs: started.wallNs + 3000n, monotonicNs: started.monotonicNs + 2000n};
    let native: AttestationSignatureStats = {inputSignatures: 2, freshVerifications: 2, started, finished};
    const transition = vi.fn((_input: unknown, options: StateTransitionOpts) => {
      if (options.attestationSignatureStats) Object.assign(options.attestationSignatureStats, native);
      return {hashTreeRoot: () => Buffer.alloc(32, 8)};
    });
    chain.regen.getPreState.mockResolvedValue({...state, stateTransition: transition} as unknown as IBeaconStateView);
    const run = (validSignatures = false) =>
      verifyBlocksInEpoch.call(
        chain,
        generateProtoBlock({slot: 0}),
        [input],
        null,
        {skipVerifyExecutionPayload: true, validSignatures},
        orbit.verifications([input], cl, attempt && new Map([[input, attempt.ref]]))
      );
    await expect(run()).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_STATE_ROOT}});
    const first = records.at(-1);
    expect(first?.data).toMatchObject({
      outcome: "valid",
      block_root: root,
      cl_processing: records.find((r) => r.event_name === ClEvent.objectProcessed)?.data.attempt,
      input_signatures: 2,
      fresh_verifications: 2,
      cache_hits: 0,
      counts_coverage: "complete",
      started: session.pointAt(started.wallNs, started.monotonicNs),
      finished: session.pointAt(finished.wallNs, finished.monotonicNs),
    });
    const fail = (error: Error, stats: AttestationSignatureStats, validSignatures = false) => {
      transition.mockImplementationOnce((_input, options) => {
        if (options.attestationSignatureStats) Object.assign(options.attestationSignatureStats, stats);
        throw error;
      });
      return run(validSignatures);
    };
    const nativeError = (code: string, message = code): Error => Object.assign(Error(message), {code});
    const afterFirst = {wallNs: started.wallNs + 1000n, monotonicNs: started.monotonicNs + 1000n};
    const startedPoint = session.pointAt(started.wallNs, started.monotonicNs);
    const passed = {
      outcome: "valid",
      reason: "none",
      closed: {cause: "resolved"},
      started: startedPoint,
      finished: session.pointAt(finished.wallNs, finished.monotonicNs),
      counts_coverage: "complete",
      fresh_verifications: 2,
      cache_hits: 0,
    };
    const notReached = {
      outcome: "not_reached",
      reason: "early_gate",
      closed: {cause: "resolved"},
      started: {missing: "not_reached"},
      finished: {missing: "not_reached"},
      counts_coverage: "not_reached",
      fresh_verifications: {missing: "not_reached"},
      cache_hits: {missing: "not_reached"},
    };
    const failures: [string, Error, AttestationSignatureStats, Record<string, unknown>, string | undefined][] = [
      [
        "an invalid attestation signature",
        nativeError("InvalidSignature", "attestation.signature slot=0 validator_index=1"),
        {inputSignatures: 2, freshVerifications: 1, started, finished: afterFirst},
        {
          outcome: "invalid",
          reason: "invalid_signature",
          closed: {cause: "resolved"},
          started: startedPoint,
          finished: session.pointAt(afterFirst.wallNs, afterFirst.monotonicNs),
          counts_coverage: "complete",
          fresh_verifications: 1,
          cache_hits: 0,
        },
        "invalid_signature",
      ],
      [
        "a missing attester key",
        nativeError("PubkeyNotFound", "validator_index=2"),
        {inputSignatures: 2, freshVerifications: 1, started, finished: afterFirst},
        {
          outcome: "failed",
          reason: "other",
          closed: {cause: "resolved"},
          started: startedPoint,
          finished: {missing: "not_exposed"},
          counts_coverage: "complete",
          fresh_verifications: 1,
          cache_hits: 0,
        },
        "other",
      ],
      ["the orbit cap", nativeError("TooManyOrbitAttestationSignatures"), native, passed, undefined],
      ["a participation check", nativeError("InvalidAttestationSource"), native, passed, undefined],
      ["a voluntary exit", nativeError("InvalidVoluntaryExit"), native, passed, undefined],
      [
        "the proposer signature",
        nativeError("InvalidSignature", "proposer.signature"),
        {inputSignatures: 0, freshVerifications: 0, started: null, finished: null},
        notReached,
        undefined,
      ],
      [
        "the first attestation",
        nativeError("InvalidAttestationSlotNotWithInInclusionWindow"),
        {inputSignatures: 2, freshVerifications: 0, started: null, finished: null},
        notReached,
        undefined,
      ],
    ];
    for (const [name, error, stats, expected, errorType] of failures) {
      await expect(fail(error, stats), name).rejects.toMatchObject({
        type: {code: BlockErrorCode.PER_BLOCK_PROCESSING_ERROR},
      });
      const record = records.at(-1);
      if (!record) throw Error(`Missing record of ${name}`);
      expect(record.data, name).toMatchObject({input_signatures: 2, ...expected});
      expect(toLogAttributes(record)["error.type"], name).toBe(errorType);
    }
    const attempts = records.filter((r) => r.event_name === OrbitEvent.blockVerification).map((r) => r.data.attempt);
    expect(new Set(attempts.map((a) => (a as {id: string}).id)).size).toBe(failures.length + 1);
    await expect(fail(nativeError("TooManyOrbitAttestationSignatures"), native, true)).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({...notReached, input_signatures: 2});

    block.message.body.attestations = [];
    const empty = {inputSignatures: 0, freshVerifications: 0, started: null, finished: null};
    for (const [code, message] of [
      ["BidSlotMismatch"],
      ["BlockProposerSlashed"],
      ["InvalidProposerIndex"],
      ["ParentExecutionRequestsRootMismatch"],
      ["InvalidNextWithdrawalBuilderIndex"],
      ["SelfBuildNonZeroSignature"],
      ["InvalidVrfProof"],
      ["InvalidSignatureCounts"],
      ["InvalidProposerSlashingSignature"],
      ["InvalidAttesterSlashingAttestationInvalid"],
      ["AttestingSetNotFound"],
      ["PubkeyNotFound", "proposer_index=2"],
    ]) {
      await expect(fail(nativeError(code, message), empty), code).rejects.toThrow();
      expect(records.at(-1)?.data, code).toMatchObject({...notReached, input_signatures: 0});
    }
    await expect(fail(nativeError("InvalidVoluntaryExit"), empty)).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({
      outcome: "unknown",
      reason: "none",
      closed: {cause: "interrupted"},
      started: {missing: "not_applicable"},
      finished: {missing: "not_applicable"},
      input_signatures: 0,
      counts_coverage: "complete",
      fresh_verifications: 0,
      cache_hits: 0,
    });
    native = empty;
    await expect(run()).rejects.toMatchObject({type: {code: BlockErrorCode.INVALID_STATE_ROOT}});
    expect(records.at(-1)?.data).toMatchObject({
      ...passed,
      started: {missing: "not_applicable"},
      finished: {missing: "not_applicable"},
      input_signatures: 0,
      fresh_verifications: 0,
    });
  });
});
