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
import {BlockInputNoData, BlockInputSource} from "../../../../../src/chain/blocks/blockInput/index.js";
import {verifyBlocksInEpoch} from "../../../../../src/chain/blocks/verifyBlock.js";
import {BlockErrorCode} from "../../../../../src/chain/errors/index.js";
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
        eligible: {scope: "examined", core: 100, orbit: orbitCount},
        selected: {core: 100, orbit: MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK},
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
        eligible: {scope: "examined", core: 1, orbit: 1},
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

  it("links only the causal CL attempt and times ordinary XMSS by the native stats before a later state root failure", async () => {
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
    transition.mockImplementationOnce(() => {
      throw Object.assign(Error("attestation.signature slot=0 validator_index=2"), {code: "InvalidSignature"});
    });
    await expect(run()).rejects.toMatchObject({type: {code: BlockErrorCode.PER_BLOCK_PROCESSING_ERROR}});
    const retry = records.at(-1);
    if (!retry) throw Error("Missing retry");
    expect(retry.data).toMatchObject({
      outcome: "invalid",
      counts_coverage: "partial",
      fresh_verifications: {missing: "not_exposed"},
      cache_hits: 0,
    });
    expect(retry.data.attempt).not.toEqual(first?.data.attempt);
    expect(toLogAttributes(retry)["error.type"]).toBe("invalid_signature");
    transition.mockImplementationOnce(() => {
      throw Object.assign(Error("proposer.signature"), {code: "InvalidSignature"});
    });
    await expect(run()).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({outcome: "unknown", closed: {cause: "interrupted"}});
    for (const code of [
      "BidSlotMismatch",
      "BlockProposerSlashed",
      "InvalidProposerIndex",
      "ParentExecutionRequestsRootMismatch",
      "InvalidNextWithdrawalBuilderIndex",
      "SelfBuildNonZeroSignature",
      "InvalidVrfProof",
      "InvalidSignatureCounts",
      "InvalidProposerSlashingSignature",
      "InvalidAttesterSlashingAttestationInvalid",
      "AttestingSetNotFound",
    ]) {
      transition.mockImplementationOnce(() => {
        throw Object.assign(Error(code), {code});
      });
      await expect(run(), code).rejects.toThrow();
      expect(records.at(-1)?.data, code).toMatchObject({
        outcome: "not_reached",
        reason: "early_gate",
        closed: {cause: "resolved"},
        input_signatures: 2,
        counts_coverage: "not_reached",
        fresh_verifications: {missing: "not_reached"},
        cache_hits: {missing: "not_reached"},
      });
    }
    transition.mockImplementationOnce(() => {
      throw Object.assign(Error("proposer_index=2"), {code: "PubkeyNotFound"});
    });
    await expect(run()).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({outcome: "not_reached", reason: "early_gate"});
    transition.mockImplementationOnce(() => {
      throw Object.assign(Error("validator_index=2"), {code: "PubkeyNotFound"});
    });
    await expect(run()).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({outcome: "unknown", closed: {cause: "interrupted"}});
    transition.mockImplementationOnce((_input, options) => {
      if (options.attestationSignatureStats) Object.assign(options.attestationSignatureStats, native);
      throw Object.assign(Error("orbit cap"), {code: "TooManyOrbitAttestationSignatures"});
    });
    await expect(run()).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({outcome: "valid", fresh_verifications: 2});
    transition.mockImplementationOnce(() => {
      throw Object.assign(Error("orbit cap on trusted block"), {code: "TooManyOrbitAttestationSignatures"});
    });
    await expect(run(true)).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({outcome: "not_reached", counts_coverage: "not_reached"});
    block.message.body.attestations = [];
    native = {inputSignatures: 0, freshVerifications: 0, started: null, finished: null};
    await expect(run()).rejects.toThrow();
    expect(records.at(-1)?.data).toMatchObject({
      outcome: "valid",
      input_signatures: 0,
      counts_coverage: "complete",
      fresh_verifications: 0,
      cache_hits: 0,
      started: {missing: "not_applicable"},
      finished: {missing: "not_applicable"},
    });
  });
});
