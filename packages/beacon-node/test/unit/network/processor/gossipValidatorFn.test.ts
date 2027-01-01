import {TopicValidatorResult} from "@libp2p/gossipsub";
import {describe, expect, it, vi} from "vitest";
import {BeaconConfig, createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, SLOTS_PER_EPOCH, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {interopSecretKey} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {BlsSingleThreadVerifier} from "../../../../src/chain/bls/singleThread.js";
import {
  AttestationErrorCode,
  BlockErrorCode,
  GossipErrorCode,
  VoluntaryExitErrorCode,
} from "../../../../src/chain/errors/index.js";
import {ChainEvent, ChainEventEmitter, IBeaconChain} from "../../../../src/chain/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/seenBlockProposers.js";
import {INetworkCore} from "../../../../src/network/core/index.js";
import {NetworkEventBus} from "../../../../src/network/events.js";
import {GossipType} from "../../../../src/network/gossip/interface.js";
import {PeerAction} from "../../../../src/network/peers/index.js";
import {AggregatorTracker} from "../../../../src/network/processor/aggregatorTracker.js";
import {getGossipHandlers} from "../../../../src/network/processor/gossipHandlers.js";
import {
  getGossipValidatorBatchFn,
  getGossipValidatorFn,
  rejectPeerAction,
} from "../../../../src/network/processor/gossipValidatorFn.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";

describe("rejectPeerAction", () => {
  it.each(Object.values(GossipType))("uses low tolerance for malformed SSZ on %s", (type) => {
    expect(rejectPeerAction(type, GossipErrorCode.INVALID_SERIALIZED_BYTES_ERROR_CODE)).toBe(
      PeerAction.LowToleranceError
    );
  });

  it.each([
    [GossipType.beacon_block, PeerAction.LowToleranceError],
    [GossipType.beacon_attestation, PeerAction.MidToleranceError],
    [GossipType.voluntary_exit, PeerAction.HighToleranceError],
  ] as const)("preserves the default penalty on %s", (type, action) => {
    expect(rejectPeerAction(type, GossipErrorCode.INVALID_SLOT)).toBe(action);
  });

  it.each([
    [GossipType.beacon_block, BlockErrorCode.PROPOSAL_SIGNATURE_INVALID],
    [GossipType.beacon_attestation, AttestationErrorCode.INVALID_SIGNATURE],
    [GossipType.voluntary_exit, VoluntaryExitErrorCode.INVALID_SIGNATURE],
  ] as const)("preserves fatal signature penalties on %s", (type, code) => {
    expect(rejectPeerAction(type, code)).toBe(PeerAction.Fatal);
  });
});

describe("gossip SSZ rejection", () => {
  it.each([GossipType.beacon_aggregate_and_proof, GossipType.voluntary_exit] as const)(
    "reports malformed %s once with low tolerance without marking the peer fatal",
    async (type) => {
      const reportPeer = vi.fn();
      const onFatalPeer = vi.fn();
      const modules = {
        chain: getMockedBeaconChain(),
        config: createBeaconConfig(defaultConfig, new Uint8Array(32)),
        logger: getMockedLogger(),
        metrics: null,
        core: {reportPeer} as unknown as INetworkCore,
        events: new NetworkEventBus(),
        aggregatorTracker: new AggregatorTracker(),
      };
      const validator = getGossipValidatorFn(getGossipHandlers(modules, {}), modules, onFatalPeer);
      const propagationSource = "16Uiu2HAmInvalidSszPeer";
      const data =
        type === GossipType.beacon_aggregate_and_proof
          ? ssz.phase0.SignedAggregateAndProof.serialize(ssz.phase0.SignedAggregateAndProof.defaultValue())
          : new Uint8Array();
      if (type === GossipType.beacon_aggregate_and_proof) {
        // Preserve the permitted byte length but corrupt the first variable-field offset.
        new DataView(data.buffer, data.byteOffset, data.byteLength).setUint32(0, 0, true);
      }

      expect(
        await validator({
          topic: {type, boundary: {fork: ForkName.phase0, epoch: 0}},
          msg: {type: "unsigned", topic: type, data},
          propagationSource,
          clientAgent: "test",
          clientVersion: "test",
          seenTimestampSec: 0,
          msgSlot: null,
        })
      ).toBe(TopicValidatorResult.Reject);
      expect(reportPeer).toHaveBeenCalledExactlyOnceWith(
        propagationSource,
        PeerAction.LowToleranceError,
        GossipErrorCode.INVALID_SERIALIZED_BYTES_ERROR_CODE
      );
      expect(onFatalPeer).not.toHaveBeenCalled();
    }
  );
  it("reports a malformed beacon_attestation in a batch once with low tolerance without marking the peer fatal", async () => {
    const reportPeer = vi.fn();
    const onFatalPeer = vi.fn();
    const chain = {
      ...getMockedBeaconChain(),
      opts: {minSameMessageSignatureSetsToBatch: 2},
      seenAttestationDatas: {get: () => null},
      bls: {verifySignatureSets: vi.fn(), verifySignatureSetsSameMessage: vi.fn()},
    } as unknown as IBeaconChain;
    const modules = {
      chain,
      config: createBeaconConfig(defaultConfig, new Uint8Array(32)),
      logger: getMockedLogger(),
      metrics: null,
      core: {reportPeer} as unknown as INetworkCore,
      events: new NetworkEventBus(),
      aggregatorTracker: new AggregatorTracker(),
    };
    const validator = getGossipValidatorBatchFn(getGossipHandlers(modules, {}), modules, onFatalPeer);
    const propagationSource = "16Uiu2HAmInvalidSszPeer";
    const data = ssz.electra.SingleAttestation.serialize(ssz.electra.SingleAttestation.defaultValue());
    // Keeps the length, slot and root but sets committee_index above Number.MAX_SAFE_INTEGER
    data[7] = 0xff;

    expect(
      await validator([
        {
          topic: {
            type: GossipType.beacon_attestation,
            boundary: {fork: ForkName.electra, epoch: defaultConfig.ELECTRA_FORK_EPOCH},
            subnet: 0,
          },
          msg: {type: "unsigned", topic: GossipType.beacon_attestation, data},
          propagationSource,
          clientAgent: "test",
          clientVersion: "test",
          seenTimestampSec: 0,
          msgSlot: 0,
        },
      ])
    ).toEqual([TopicValidatorResult.Reject]);
    expect(reportPeer).toHaveBeenCalledExactlyOnceWith(
      propagationSource,
      PeerAction.LowToleranceError,
      GossipErrorCode.INVALID_SERIALIZED_BYTES_ERROR_CODE
    );
    expect(onFatalPeer).not.toHaveBeenCalled();
  });
});

describe("unknown parent gossip block", () => {
  const propagationSource = "16Uiu2HAmUnknownParentPeer";

  function setup(config: BeaconConfig, currentSlot = 1) {
    const reportPeer = vi.fn();
    const onFatalPeer = vi.fn();
    const bls = new BlsSingleThreadVerifier({metrics: null});
    const verifySignatureSets = vi.spyOn(bls, "verifySignatureSets");
    const emitter = new ChainEventEmitter();
    const onUnknownParent = vi.fn();
    emitter.on(ChainEvent.blockUnknownParent, onUnknownParent);
    const chain = {
      config,
      opts: {},
      clock: new ClockStopped(currentSlot),
      forkChoice: {
        getFinalizedCheckpoint: () => ({epoch: 0}),
        getBlockHexDefaultStatus: () => null,
        hasBlockHexUnsafe: () => false,
      },
      seenBlockProposers: new SeenBlockProposers(),
      seenBlockInputCache: {
        isVerifiedProposerSignature: () => false,
        markValidatingBlock: vi.fn(),
        unmarkValidatingBlock: vi.fn(),
      },
      pubkeyCache,
      bls,
      emitter,
      processProposerEquivocation: vi.fn(),
    } as unknown as IBeaconChain;
    const modules = {
      chain,
      config,
      logger: getMockedLogger(),
      metrics: null,
      core: {reportPeer} as unknown as INetworkCore,
      events: new NetworkEventBus(),
      aggregatorTracker: new AggregatorTracker(),
    };
    const validator = getGossipValidatorFn(getGossipHandlers(modules, {}), modules, onFatalPeer);
    const validate = (fork: ForkName, data: Uint8Array): Promise<TopicValidatorResult> =>
      validator({
        topic: {type: GossipType.beacon_block, boundary: {fork, epoch: 0}},
        msg: {type: "unsigned", topic: GossipType.beacon_block, data},
        propagationSource,
        clientAgent: "test",
        clientVersion: "test",
        seenTimestampSec: 0,
        msgSlot: null,
      });
    return {validate, reportPeer, onFatalPeer, verifySignatureSets, onUnknownParent};
  }

  it("rejects a proposer index outside the pubkey cache with low tolerance", async () => {
    const config = createBeaconConfig(defaultConfig, new Uint8Array(32));
    const {validate, reportPeer, onFatalPeer, verifySignatureSets, onUnknownParent} = setup(config);
    const signedBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    signedBlock.message.slot = 1;
    signedBlock.message.proposerIndex = pubkeyCache.size;

    expect(await validate(ForkName.phase0, ssz.phase0.SignedBeaconBlock.serialize(signedBlock))).toBe(
      TopicValidatorResult.Reject
    );
    expect(reportPeer).toHaveBeenCalledExactlyOnceWith(
      propagationSource,
      PeerAction.LowToleranceError,
      BlockErrorCode.UNKNOWN_PROPOSER
    );
    expect(onFatalPeer).not.toHaveBeenCalled();
    expect(verifySignatureSets).not.toHaveBeenCalled();
    expect(onUnknownParent).not.toHaveBeenCalled();
  });

  it("rejects an izar block with an invalid signature only once the XMSS key of its proposer is loaded", async () => {
    const config = createBeaconConfig(
      {
        ...defaultConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: 0,
        IZAR_FORK_EPOCH: 1,
      },
      new Uint8Array(32)
    );
    const {validate, reportPeer, onFatalPeer, onUnknownParent} = setup(config, SLOTS_PER_EPOCH);
    const proposerIndex = pubkeyCache.size;
    pubkeyCache.append(proposerIndex, interopSecretKey(proposerIndex).toPublicKey().toBytes());
    const signedBlock = ssz.izar.SignedBeaconBlock.defaultValue();
    signedBlock.message.slot = SLOTS_PER_EPOCH;
    signedBlock.message.proposerIndex = proposerIndex;

    const data = ssz.izar.SignedBeaconBlock.serialize(signedBlock);

    expect(await validate(ForkName.izar, data)).toBe(TopicValidatorResult.Ignore);
    expect(reportPeer).not.toHaveBeenCalled();

    const getXmssPubkey = vi.spyOn(pubkeyCache, "getXmssPubkey").mockReturnValue(new Uint8Array(XMSS_PUBKEY_SIZE));
    try {
      expect(await validate(ForkName.izar, data)).toBe(TopicValidatorResult.Reject);
    } finally {
      getXmssPubkey.mockRestore();
    }
    expect(reportPeer).toHaveBeenCalledExactlyOnceWith(
      propagationSource,
      PeerAction.Fatal,
      BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
    );
    expect(onFatalPeer).toHaveBeenCalledOnce();
    expect(onUnknownParent).not.toHaveBeenCalled();
  });
});
