import {beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView} from "@lodestar/state-transition";
import {gloas, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {getBeaconBlockApi} from "../../../../../../src/api/impl/beacon/blocks/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {PayloadEnvelopeInput} from "../../../../../../src/chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";
import {PayloadEnvelopeInputSource} from "../../../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {SeenBlockProposers} from "../../../../../../src/chain/seenCache/seenBlockProposers.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {generateProtoBlock} from "../../../../../utils/typeGenerator.js";

vi.mock("../../../../../../src/chain/blocks/verifyExecutionPayloadEnvelope.js", () => ({
  verifyExecutionPayloadEnvelope: vi.fn(),
}));
vi.mock("../../../../../../src/chain/validation/executionPayloadEnvelope.js", () => ({
  validateApiExecutionPayloadEnvelope: vi.fn(),
}));

describe("api - beacon - publishExecutionPayloadEnvelope", () => {
  const config = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
    ELECTRA_FORK_EPOCH: 0,
    FULU_FORK_EPOCH: 0,
    GLOAS_FORK_EPOCH: 0,
  });
  let modules: ApiTestModules;

  beforeEach(() => {
    modules = getApiTestModules({config});
    Object.defineProperty(modules.chain, "blockProductionCache", {value: {get: vi.fn()}});
    Object.defineProperty(modules.chain, "seenBlockProposers", {value: new SeenBlockProposers()});
    modules.network.publishSignedExecutionPayloadEnvelope = vi.fn();
    modules.chain.processExecutionPayload = vi.fn();
  });

  describe("broadcast_validation=consensus_and_equivocation", () => {
    it("rejects an envelope for an observed proposer equivocation", async () => {
      const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      const slot = signedBlock.message.slot;
      const proposerIndex = signedBlock.message.proposerIndex;
      const blockRoot = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message));
      const conflictingBlockRoot = toRootHex(Buffer.alloc(32, 1));
      const payloadInput = PayloadEnvelopeInput.createFromBlock({
        blockRootHex: blockRoot,
        block: signedBlock,
        forkName: ForkName.gloas,
        sampledColumns: [],
        custodyColumns: [],
        seenTimestampSec: 0,
        source: PayloadEnvelopeInputSource.byRange,
        daOutOfRange: false,
      });
      const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      signedEnvelope.message.beaconBlockRoot = fromHex(blockRoot);
      signedEnvelope.message.payload.slotNumber = slot;

      modules.forkChoice.getBlockHex.mockReturnValue(generateProtoBlock({slot}));
      vi.mocked(modules.chain.seenPayloadEnvelopeInputCache.get).mockReturnValue(payloadInput);
      modules.chain.regen.getBlockSlotState.mockResolvedValue({forkName: ForkName.gloas} as IBeaconStateView);
      modules.chain.seenBlockProposers.add(slot, proposerIndex, blockRoot);
      modules.chain.seenBlockProposers.observeBlockRoot(
        slot,
        proposerIndex,
        blockRoot,
        ssz.phase0.SignedBeaconBlockHeader.defaultValue()
      );
      modules.chain.seenBlockProposers.observeBlockRoot(
        slot,
        proposerIndex,
        conflictingBlockRoot,
        ssz.phase0.SignedBeaconBlockHeader.defaultValue()
      );

      const api = getBeaconBlockApi(defaultApiOptions, modules);
      await expect(
        api.publishExecutionPayloadEnvelope({
          signedEnvelopeOrContents: signedEnvelope,
          broadcastValidation: routes.beacon.BroadcastValidation.consensusAndEquivocation,
        })
      ).rejects.toThrow(/proposer equivocation/);

      expect(modules.network.publishSignedExecutionPayloadEnvelope).not.toHaveBeenCalled();
      expect(modules.chain.processExecutionPayload).not.toHaveBeenCalled();
      expect(payloadInput.hasPayloadEnvelope()).toBe(false);
    });
  });

  describe("broadcast_validation=gossip", () => {
    function setupPayloadInput(): {
      payloadInput: PayloadEnvelopeInput;
      signedEnvelope: gloas.SignedExecutionPayloadEnvelope;
    } {
      const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      const slot = signedBlock.message.slot;
      const blockRoot = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(signedBlock.message));
      const payloadInput = PayloadEnvelopeInput.createFromBlock({
        blockRootHex: blockRoot,
        block: signedBlock,
        forkName: ForkName.gloas,
        sampledColumns: [],
        custodyColumns: [],
        seenTimestampSec: 0,
        source: PayloadEnvelopeInputSource.byRange,
        daOutOfRange: false,
      });
      const signedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
      signedEnvelope.message.beaconBlockRoot = fromHex(blockRoot);
      signedEnvelope.message.payload.slotNumber = slot;

      modules.forkChoice.getBlockHex.mockReturnValue(generateProtoBlock({slot}));
      vi.mocked(modules.chain.seenPayloadEnvelopeInputCache.get).mockReturnValue(payloadInput);
      return {payloadInput, signedEnvelope};
    }

    it("skips signature verification on import of the submitted envelope", async () => {
      const {payloadInput, signedEnvelope} = setupPayloadInput();

      const api = getBeaconBlockApi(defaultApiOptions, modules);
      await api.publishExecutionPayloadEnvelope({
        signedEnvelopeOrContents: signedEnvelope,
        broadcastValidation: routes.beacon.BroadcastValidation.gossip,
      });

      expect(payloadInput.getPayloadEnvelope()).toBe(signedEnvelope);
      expect(modules.chain.processExecutionPayload).toHaveBeenCalledWith(payloadInput, {validSignature: true});
    });

    it("verifies signature on import of an envelope added by another source", async () => {
      const {payloadInput, signedEnvelope} = setupPayloadInput();
      const cachedEnvelope = ssz.gloas.SignedExecutionPayloadEnvelope.clone(signedEnvelope);
      cachedEnvelope.signature = Buffer.alloc(96, 1);
      payloadInput.addPayloadEnvelope({
        envelope: cachedEnvelope,
        source: PayloadEnvelopeInputSource.byRange,
        seenTimestampSec: 0,
        peerIdStr: undefined,
      });

      const api = getBeaconBlockApi(defaultApiOptions, modules);
      await api.publishExecutionPayloadEnvelope({
        signedEnvelopeOrContents: signedEnvelope,
        broadcastValidation: routes.beacon.BroadcastValidation.gossip,
      });

      expect(payloadInput.getPayloadEnvelope()).toBe(cachedEnvelope);
      expect(modules.chain.processExecutionPayload).toHaveBeenCalledWith(payloadInput, {validSignature: false});
    });

    it.each<{
      mode: "before" | "instead";
      activeSlots?: {from: number; to: number};
      open?: boolean;
      published: string[];
    }>([
      {mode: "before", published: ["next", "genuine"]},
      {mode: "instead", published: ["next"]},
      {mode: "instead", activeSlots: {from: 0, to: 0}, published: ["next"]},
      {mode: "instead", activeSlots: {from: 1, to: 9}, published: ["genuine"]},
      // The topics of the next fork are not open yet
      {mode: "instead", open: false, published: ["next", "genuine"]},
    ])("envelope on next fork topic %o", async ({mode, activeSlots, open = true, published}) => {
      const {payloadInput, signedEnvelope} = setupPayloadInput();
      Object.assign(modules.chain.opts, {
        adversarialForkEnvelopeOnNextForkTopic: mode,
        adversarialActiveSlots: activeSlots,
      });
      const calls: string[] = [];
      modules.network.publishSignedExecutionPayloadEnvelopeOnNextForkTopic = vi.fn(async () => {
        calls.push("next");
        return open ? {fork: ForkName.heze, sentPeers: 1} : null;
      });
      vi.mocked(modules.network.publishSignedExecutionPayloadEnvelope).mockImplementation(async () => {
        calls.push("genuine");
        return 1;
      });

      const api = getBeaconBlockApi(defaultApiOptions, modules);
      await api.publishExecutionPayloadEnvelope({
        signedEnvelopeOrContents: signedEnvelope,
        broadcastValidation: routes.beacon.BroadcastValidation.gossip,
      });

      expect(calls).toEqual(published);
      // The own node must not see a payload that nobody else gets
      const genuine = published.includes("genuine");
      expect(payloadInput.hasPayloadEnvelope()).toBe(genuine);
      expect(modules.chain.processExecutionPayload).toHaveBeenCalledTimes(genuine ? 1 : 0);
    });
  });
});
