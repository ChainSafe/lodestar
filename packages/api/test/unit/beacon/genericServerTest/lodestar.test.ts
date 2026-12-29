import {FastifyInstance} from "fastify";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {Type, toHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {chainConfig, config} from "@lodestar/config/default";
import {ForkAll, ForkName} from "@lodestar/params";
import {SignedBeaconBlock, sszTypesFor} from "@lodestar/types";
import {getClient} from "../../../../src/beacon/client/lodestar.js";
import {Endpoints, FastConfirmationInfoType, getDefinitions} from "../../../../src/beacon/routes/lodestar.js";
import {getRoutes} from "../../../../src/beacon/server/lodestar.js";
import {HttpClient} from "../../../../src/utils/client/httpClient.js";
import {AnyEndpoint} from "../../../../src/utils/codecs.js";
import {FastifyRoute} from "../../../../src/utils/server/index.js";
import {WireFormat} from "../../../../src/utils/wireFormat.js";
import {getMockApi, getTestServer} from "../../../utils/utils.js";

const root = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

describe("beacon / lodestar", () => {
  describe("route responses", () => {
    const mockApi = getMockApi<Endpoints>(getDefinitions(config));
    let baseUrl: string;
    let server: FastifyInstance;

    beforeAll(async () => {
      const res = getTestServer();
      server = res.server;
      for (const route of Object.values(getRoutes(config, mockApi))) {
        server.route(route as FastifyRoute<AnyEndpoint>);
      }
      baseUrl = await res.start();
    });

    afterAll(async () => {
      if (server !== undefined) await server.close();
    });

    it("setEnvelopeSpamTargets", async () => {
      mockApi.setEnvelopeSpamTargets.mockResolvedValue(undefined);
      const client = getClient(config, new HttpClient({baseUrl}));

      const res = await client.setEnvelopeSpamTargets({peerIds: ["peer-a", "peer-b"], count: 16});
      expect(res.ok).toBe(true);
      expect(mockApi.setEnvelopeSpamTargets.mock.calls[0][0]).toStrictEqual({peerIds: ["peer-a", "peer-b"], count: 16});

      const cleared = await client.setEnvelopeSpamTargets({peerIds: []});
      expect(cleared.ok).toBe(true);
      expect(mockApi.setEnvelopeSpamTargets.mock.calls[1][0]).toStrictEqual({peerIds: [], count: undefined});
    });

    it("getFastConfirmationInfo", async () => {
      const data = {
        confirmed: {root: root(0xaa), slot: 100},
        head: {root: root(0xbb), slot: 102},
        justifiedCheckpoint: {root: root(0xcc), epoch: 3},
        finalizedCheckpoint: {root: root(0xdd), epoch: 2},
        previousEpochObservedJustifiedCheckpoint: {root: root(0xee), epoch: 2},
        currentEpochObservedJustifiedCheckpoint: {root: root(0xff), epoch: 3},
        previousEpochGreatestUnrealizedCheckpoint: {root: root(0x11), epoch: 2},
        previousSlotHead: root(0x22),
        currentSlotHead: root(0x33),
      };
      mockApi.getFastConfirmationInfo.mockResolvedValue({data});

      const httpClient = new HttpClient({baseUrl});
      const client = getClient(config, httpClient);

      const resJson = await client.getFastConfirmationInfo({responseWireFormat: WireFormat.json});

      expect(resJson.ok).toBe(true);
      expect(resJson.wireFormat()).toBe(WireFormat.json);
      expect(resJson.json().data).toStrictEqual({
        confirmed: {root: toHexString(root(0xaa)), slot: "100"},
        head: {root: toHexString(root(0xbb)), slot: "102"},
        justified_checkpoint: {root: toHexString(root(0xcc)), epoch: "3"},
        finalized_checkpoint: {root: toHexString(root(0xdd)), epoch: "2"},
        previous_epoch_observed_justified_checkpoint: {root: toHexString(root(0xee)), epoch: "2"},
        current_epoch_observed_justified_checkpoint: {root: toHexString(root(0xff)), epoch: "3"},
        previous_epoch_greatest_unrealized_checkpoint: {root: toHexString(root(0x11)), epoch: "2"},
        previous_slot_head: toHexString(root(0x22)),
        current_slot_head: toHexString(root(0x33)),
      });

      const resSsz = await client.getFastConfirmationInfo({responseWireFormat: WireFormat.ssz});

      expect(resSsz.ok).toBe(true);
      expect(resSsz.wireFormat()).toBe(WireFormat.ssz);
      expect(toHexString(resSsz.ssz())).toBe(toHexString(FastConfirmationInfoType.serialize(data)));
    });

    it("getHistoricalSummaries", async () => {
      const proof = [root(0xaa), root(0xbb), root(0xcc), root(0xdd), root(0xee)];
      const data = {
        slot: 1,
        historicalSummaries: [{blockSummaryRoot: root(0x01), stateSummaryRoot: root(0x02)}],
        proof,
      };
      const proofHex = proof.map((node) => toHexString(node));
      mockApi.getHistoricalSummaries.mockResolvedValue({
        data,
        meta: {version: ForkName.electra, executionOptimistic: false, finalized: false},
      });

      const httpClient = new HttpClient({baseUrl});
      const client = getClient(config, httpClient);

      const resJson = await client.getHistoricalSummaries({stateId: "head"}, {responseWireFormat: WireFormat.json});

      expect(resJson.ok).toBe(true);
      expect(resJson.wireFormat()).toBe(WireFormat.json);
      expect(resJson.json().data).toStrictEqual({
        slot: "1",
        historical_summaries: [
          {block_summary_root: toHexString(root(0x01)), state_summary_root: toHexString(root(0x02))},
        ],
        proof: proofHex,
      });
      expect(resJson.value().proof.map((node) => toHexString(node))).toStrictEqual(proofHex);

      const resSsz = await client.getHistoricalSummaries({stateId: "head"}, {responseWireFormat: WireFormat.ssz});

      expect(resSsz.ok, `status ${resSsz.status}: ${resSsz.error()?.message}`).toBe(true);
      expect(resSsz.wireFormat()).toBe(WireFormat.ssz);
      expect(resSsz.value().proof.map((node) => toHexString(node))).toStrictEqual(proofHex);
    });
  });

  describe.each([ForkName.gloas, ForkName.heze, ForkName.izar] as const)(
    "publishBlockEquivocation (ssz round-trip) - %s",
    (fork) => {
      const forkConfig = createChainForkConfig({
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: fork === ForkName.gloas ? Infinity : 0,
        IZAR_FORK_EPOCH: fork === ForkName.izar ? 0 : Infinity,
      });
      const SignedBeaconBlockType = sszTypesFor(fork).SignedBeaconBlock as Type<SignedBeaconBlock<ForkAll>>;
      const mockApi = getMockApi<Endpoints>(getDefinitions(forkConfig));
      let baseUrl: string;
      let server: FastifyInstance;

      beforeAll(async () => {
        const res = getTestServer();
        server = res.server;
        for (const route of Object.values(getRoutes(forkConfig, mockApi))) {
          server.route(route as FastifyRoute<AnyEndpoint>);
        }
        baseUrl = await res.start();
      });

      afterAll(async () => {
        if (server !== undefined) await server.close();
      });

      it("publishBlockEquivocation", async () => {
        mockApi.publishBlockEquivocation.mockResolvedValue(undefined);

        const [selfBuiltBlock, builderBlock, extraBlock] = [0, 1, 2].map((byte) => {
          const block = SignedBeaconBlockType.defaultValue();
          block.message.body.graffiti = Buffer.alloc(32, byte);
          return block;
        });
        const client = getClient(forkConfig, new HttpClient({baseUrl}));

        const res = await client.publishBlockEquivocation({
          selfBuiltBlock,
          builderBlock,
          extraBlocks: [extraBlock],
          builderPeersBps: 4000,
          importExtraBlocks: true,
        });

        expect(res.ok).toBe(true);
        expect(mockApi.publishBlockEquivocation).toHaveBeenCalledOnce();
        const [args] = mockApi.publishBlockEquivocation.mock.calls[0];
        expect(args.builderPeersBps).toBe(4000);
        expect(args.importExtraBlocks).toBe(true);
        expect(args.extraBlocks).toHaveLength(1);
        for (const [received, sent] of [
          [args.selfBuiltBlock, selfBuiltBlock],
          [args.builderBlock, builderBlock],
          [args.extraBlocks?.[0], extraBlock],
        ]) {
          expect(SignedBeaconBlockType.equals(received as typeof extraBlock, sent as typeof extraBlock)).toBe(true);
        }
      });
    }
  );
});
