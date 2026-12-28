import {PeerId} from "@libp2p/interface";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SerializedList} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {PayloadStatus} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {RespStatus, ResponseError} from "@lodestar/reqresp";
import {gloas, heze, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BeaconChain} from "../../../../../src/chain/chain.js";
import {EnvelopeReconstructionError, EnvelopeReconstructionErrorCode} from "../../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {BeaconDb} from "../../../../../src/db/beacon.js";
import {encodeArchivedHeaderEnvelope} from "../../../../../src/db/repositories/index.js";
import {IExecutionEngine} from "../../../../../src/execution/index.js";
import {onExecutionPayloadEnvelopesByRange} from "../../../../../src/network/reqresp/handlers/executionPayloadEnvelopesByRange.js";
import {onExecutionPayloadEnvelopesByRoot} from "../../../../../src/network/reqresp/handlers/executionPayloadEnvelopesByRoot.js";
import {MAX_BODIES_PER_REQUEST} from "../../../../../src/util/execution.js";
import {toSignedHeaderEnvelope} from "../../../../../src/util/headerEnvelope.js";
import {startIsolatedTmpBeaconDb} from "../../../../utils/db.js";
import {
  generateProtoBlock,
  generateSignedExecutionPayloadEnvelope,
  payloadBodiesOf,
} from "../../../../utils/typeGenerator.js";

/**
 * What a peer (reqresp handlers) or an API caller (chain getters) sees when an archived envelope cannot
 * be rebuilt. The generator itself is covered in util/execution.test.ts; this pins the serving-path mapping.
 */
describe("ExecutionPayloadEnvelopes serving paths", () => {
  const config = createChainForkConfig({GLOAS_FORK_EPOCH: 0});
  const logger = testLogger();
  const peerId = {toString: () => "test-peer"} as PeerId;
  const finalizedSlot = 20;
  let db: BeaconDb;
  let closeDb: () => Promise<void>;
  let getPayloadBodiesByHashV2: ReturnType<typeof vi.fn>;
  let chain: IBeaconChain;

  beforeEach(async () => {
    ({db, close: closeDb} = await startIsolatedTmpBeaconDb(config, "lodestar-envelope-handlers-"));
    getPayloadBodiesByHashV2 = vi.fn();
    const executionEngine = {getPayloadBodiesByHashV2} as unknown as IExecutionEngine;
    // A real chain's getters over a stubbed fork choice: finalized at 20, no non-finalized blocks in range
    chain = {
      config,
      logger,
      metrics: null,
      executionEngine,
      db,
      earliestAvailableSlot: 0,
      forkChoice: {
        getFinalizedBlock: () => generateProtoBlock({slot: finalizedSlot}),
        getHead: () => generateProtoBlock({slot: finalizedSlot, payloadStatus: PayloadStatus.FULL}),
        getAllAncestorBlocks: () => [],
        getBlockHexDefaultStatus: () => null,
      },
      seenPayloadEnvelopeInputCache: {get: () => undefined},
      serializedCache: {get: () => undefined},
      getSerializedExecutionPayloadEnvelopes: BeaconChain.prototype.getSerializedExecutionPayloadEnvelopes,
      getSerializedExecutionPayloadEnvelope: BeaconChain.prototype.getSerializedExecutionPayloadEnvelope,
      getExecutionPayloadEnvelope: BeaconChain.prototype.getExecutionPayloadEnvelope,
    } as unknown as IBeaconChain;
  });

  afterEach(() => closeDb());

  async function seed(slot: number): Promise<gloas.SignedExecutionPayloadEnvelope> {
    const full = generateSignedExecutionPayloadEnvelope(slot);
    await db.executionPayloadEnvelopeArchive.putBinary(
      slot,
      encodeArchivedHeaderEnvelope(toSignedHeaderEnvelope(full))
    );
    await db.blockArchive.putBinary(
      slot,
      ssz.gloas.SignedBeaconBlock.serialize(ssz.gloas.SignedBeaconBlock.defaultValue())
    );
    return full;
  }

  function elServes(fulls: gloas.SignedExecutionPayloadEnvelope[]) {
    const byHash = new Map(fulls.map((f) => [toRootHex(f.message.payload.blockHash), payloadBodiesOf(f)]));
    const serve = async (hashes: string[]) => hashes.map((h) => byHash.get(h) ?? null);
    getPayloadBodiesByHashV2.mockImplementation(serve);
    return serve;
  }

  async function byRange(startSlot: number, count: number): Promise<number[]> {
    const slots: number[] = [];
    for await (const {data} of onExecutionPayloadEnvelopesByRange({startSlot, count}, chain, db, peerId, "test")) {
      slots.push(ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(data).message.payload.slotNumber);
    }
    return slots;
  }

  async function seedSlots(fromSlot: number, count: number): Promise<gloas.SignedExecutionPayloadEnvelope[]> {
    const fulls: gloas.SignedExecutionPayloadEnvelope[] = [];
    for (let slot = fromSlot; slot < fromSlot + count; slot++) fulls.push(await seed(slot));
    // Roots resolve through blockArchive.getSlotByRoot; map the seeded roots to their slots
    const slotByRoot = new Map(fulls.map((f) => [toRootHex(f.message.beaconBlockRoot), f.message.payload.slotNumber]));
    vi.spyOn(db.blockArchive, "getSlotByRoot").mockImplementation(
      async (root) => slotByRoot.get(toRootHex(root)) ?? null
    );
    return fulls;
  }

  async function byRoot(roots: Uint8Array[]): Promise<number[]> {
    const slots: number[] = [];
    for await (const {data} of onExecutionPayloadEnvelopesByRoot(roots, chain, db, peerId, "test")) {
      slots.push(ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(data).message.payload.slotNumber);
    }
    return slots;
  }

  const respStatusOf = (p: Promise<unknown>): Promise<RespStatus | null> =>
    p.then(
      () => null,
      (e) => (e instanceof ResponseError ? e.status : Promise.reject(e))
    );

  describe("by-range", () => {
    it("ends the response short after the last servable envelope instead of erroring", async () => {
      const fulls = [await seed(10), await seed(11), await seed(12)];
      elServes([fulls[0], fulls[1]]); // 12 pruned on the EL
      expect(await byRange(10, 3)).toEqual([10, 11]);
    });

    it("responds RESOURCE_UNAVAILABLE when the first requested envelope cannot be served", async () => {
      const fulls = [await seed(10), await seed(11)];
      elServes([fulls[1]]); // 10 pruned, 11 servable but never reached
      expect(await respStatusOf(byRange(10, 2))).toBe(RespStatus.RESOURCE_UNAVAILABLE);
    });

    it("maps an EL outage to RESOURCE_UNAVAILABLE, not SERVER_ERROR", async () => {
      await seed(10);
      getPayloadBodiesByHashV2.mockRejectedValue(new Error("ECONNREFUSED"));
      expect(await respStatusOf(byRange(10, 1))).toBe(RespStatus.RESOURCE_UNAVAILABLE);
    });

    it("maps an unservable finalized-block envelope on the non-finalized path to RESOURCE_UNAVAILABLE, not SERVER_ERROR", async () => {
      // A migration archived the finalized block's envelope after archiveMaxSlot was computed
      const full = await seed(finalizedSlot);
      chain.forkChoice.getAllAncestorBlocks = () => [
        generateProtoBlock({
          slot: finalizedSlot,
          blockRoot: toRootHex(full.message.beaconBlockRoot),
          payloadStatus: PayloadStatus.FULL,
        }),
      ];
      elServes([]);
      expect(await respStatusOf(byRange(finalizedSlot, 1))).toBe(RespStatus.RESOURCE_UNAVAILABLE);
    });

    it("skips unfinalized pre-Gloas FULL blocks when a range spans the Fulu to Gloas boundary", async () => {
      const forkConfig = createChainForkConfig({GLOAS_FORK_EPOCH: 1});
      const gloasSlot = SLOTS_PER_EPOCH;
      const fuluSlot = gloasSlot - 1;
      const gloasEnvelope = generateSignedExecutionPayloadEnvelope(gloasSlot);
      await db.executionPayloadEnvelope.put(gloasEnvelope.message.beaconBlockRoot, gloasEnvelope);

      const fuluBlock = generateProtoBlock({
        slot: fuluSlot,
        blockRoot: toRootHex(new Uint8Array(32).fill(0x22)),
        payloadStatus: PayloadStatus.FULL,
      });
      const gloasBlock = generateProtoBlock({
        slot: gloasSlot,
        blockRoot: toRootHex(gloasEnvelope.message.beaconBlockRoot),
        payloadStatus: PayloadStatus.FULL,
      });

      const boundaryChain = {
        ...chain,
        config: forkConfig,
        forkChoice: {
          ...chain.forkChoice,
          getFinalizedBlock: () => generateProtoBlock({slot: fuluSlot - 1}),
          getHead: () => gloasBlock,
          // getAllAncestorBlocks returns descending slots; handler iterates in reverse
          getAllAncestorBlocks: () => [gloasBlock, fuluBlock],
        },
      } as unknown as IBeaconChain;

      const slots: number[] = [];
      for await (const {data} of onExecutionPayloadEnvelopesByRange(
        {startSlot: fuluSlot, count: 2},
        boundaryChain,
        db,
        peerId,
        "test"
      )) {
        slots.push(ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(data).message.payload.slotNumber);
      }
      expect(slots).toEqual([gloasSlot]);
    });
  });

  describe("by-root", () => {
    it("omits a mismatched envelope and serves the rest", async () => {
      const fulls = [await seed(10), await seed(11)];
      const bad = payloadBodiesOf(fulls[0]);
      bad.transactions = SerializedList.fromArray([Uint8Array.from([0xff])]);
      getPayloadBodiesByHashV2.mockResolvedValue([bad, payloadBodiesOf(fulls[1])]);
      // Roots resolve through blockArchive.getSlotByRoot; stub it to map our two roots to their slots
      const roots = fulls.map((f) => f.message.beaconBlockRoot);
      vi.spyOn(db.blockArchive, "getSlotByRoot").mockImplementation(async (root) =>
        toRootHex(root) === toRootHex(roots[0]) ? 10 : toRootHex(root) === toRootHex(roots[1]) ? 11 : null
      );

      const slots: number[] = [];
      for await (const {data} of onExecutionPayloadEnvelopesByRoot(roots, chain, db, peerId, "test")) {
        slots.push(ssz.gloas.SignedExecutionPayloadEnvelope.deserialize(data).message.payload.slotNumber);
      }
      expect(slots).toEqual([11]);
    });

    it("omits an envelope the EL cannot serve and serves the rest", async () => {
      const fulls = await seedSlots(10, 2);
      elServes([fulls[1]]); // 10 pruned on the EL
      expect(await byRoot(fulls.map((f) => f.message.beaconBlockRoot))).toEqual([11]);
    });

    it("serves a repeated root once, with a single EL lookup", async () => {
      const fulls = await seedSlots(10, 1);
      elServes(fulls);
      expect(await byRoot(Array.from({length: 128}, () => fulls[0].message.beaconBlockRoot))).toEqual([10]);
      expect(getPayloadBodiesByHashV2).toHaveBeenCalledTimes(1);
      expect(getPayloadBodiesByHashV2.mock.calls[0][0]).toHaveLength(1);
    });

    it("yields the first EL batch before rebuilding the next one", async () => {
      const fulls = await seedSlots(10, MAX_BODIES_PER_REQUEST + 1);
      elServes(fulls);
      const roots = fulls.map((f) => f.message.beaconBlockRoot);
      const iterator = onExecutionPayloadEnvelopesByRoot(roots, chain, db, peerId, "test")[Symbol.asyncIterator]();
      await iterator.next();
      expect(getPayloadBodiesByHashV2).toHaveBeenCalledTimes(1);
    });

    it("ends the response short when the EL fails on a later batch", async () => {
      const fulls = await seedSlots(10, MAX_BODIES_PER_REQUEST + 1);
      const serve = elServes(fulls);
      getPayloadBodiesByHashV2.mockImplementationOnce(serve).mockRejectedValueOnce(new Error("ECONNREFUSED"));
      const slots = await byRoot(fulls.map((f) => f.message.beaconBlockRoot));
      expect(slots).toEqual(fulls.slice(0, MAX_BODIES_PER_REQUEST).map((f) => f.message.payload.slotNumber));
    });

    it("maps an EL outage on the first batch to RESOURCE_UNAVAILABLE", async () => {
      const fulls = await seedSlots(10, 2);
      getPayloadBodiesByHashV2.mockRejectedValue(new Error("ECONNREFUSED"));
      expect(await respStatusOf(byRoot(fulls.map((f) => f.message.beaconBlockRoot)))).toBe(
        RespStatus.RESOURCE_UNAVAILABLE
      );
    });
  });

  describe("chain getters (REST)", () => {
    const errorCodeOf = (p: Promise<unknown>): Promise<string | null> =>
      p.then(
        () => null,
        (e) => (e instanceof EnvelopeReconstructionError ? e.type.code : Promise.reject(e))
      );

    it("throw BODY_UNAVAILABLE instead of returning null when the EL cannot serve an archived envelope", async () => {
      const full = await seed(10);
      elServes([]);
      const rootHex = toRootHex(full.message.beaconBlockRoot);
      expect(await errorCodeOf(chain.getSerializedExecutionPayloadEnvelope(10, rootHex))).toBe(
        EnvelopeReconstructionErrorCode.BODY_UNAVAILABLE
      );
      expect(await errorCodeOf(chain.getExecutionPayloadEnvelope(10, rootHex))).toBe(
        EnvelopeReconstructionErrorCode.BODY_UNAVAILABLE
      );
    });

    it("return null for an envelope that is not archived", async () => {
      const rootHex = toRootHex(generateSignedExecutionPayloadEnvelope(10).message.beaconBlockRoot);
      expect(await chain.getSerializedExecutionPayloadEnvelope(10, rootHex)).toBeNull();
      expect(await chain.getExecutionPayloadEnvelope(10, rootHex)).toBeNull();
      expect(getPayloadBodiesByHashV2).not.toHaveBeenCalled();
    });

    it("pads Gloas parent execution requests with empty PQ arrays when requested for a Heze child slot", async () => {
      const forkConfig = createChainForkConfig({GLOAS_FORK_EPOCH: 0, HEZE_FORK_EPOCH: 2});
      const parentSlot = 2 * SLOTS_PER_EPOCH - 1;
      const childSlot = 2 * SLOTS_PER_EPOCH;
      const gloasEnvelope = generateSignedExecutionPayloadEnvelope(parentSlot);
      await db.executionPayloadEnvelope.put(gloasEnvelope.message.beaconBlockRoot, gloasEnvelope);

      const boundaryChain = {
        ...chain,
        config: forkConfig,
        getParentExecutionRequests: BeaconChain.prototype.getParentExecutionRequests,
      } as unknown as IBeaconChain;

      const rootHex = toRootHex(gloasEnvelope.message.beaconBlockRoot);
      const gloasRequests = await boundaryChain.getParentExecutionRequests(parentSlot, rootHex, parentSlot);
      expect("validatorPqRegistrations" in gloasRequests).toBe(false);

      const hezeRequests = (await boundaryChain.getParentExecutionRequests(
        parentSlot,
        rootHex,
        childSlot
      )) as heze.ExecutionRequests;
      expect(hezeRequests.deposits).toEqual(gloasEnvelope.message.executionRequests.deposits);
      expect(hezeRequests.validatorPqRegistrations).toEqual([]);
      expect(hezeRequests.builderPqRegistrations).toEqual([]);
    });

    it("preserves Heze PQ requests through hot DB and header-envelope archive reconstruction", async () => {
      const hezeConfig = createChainForkConfig({GLOAS_FORK_EPOCH: 0, HEZE_FORK_EPOCH: 0});
      const {db: hezeDb, close: closeHezeDb} = await startIsolatedTmpBeaconDb(
        hezeConfig,
        "lodestar-heze-envelope-handlers-"
      );
      try {
        const base = generateSignedExecutionPayloadEnvelope(10);
        const hezeEnvelope: heze.SignedExecutionPayloadEnvelope = {
          ...base,
          message: {
            ...base.message,
            executionRequests: {
              ...base.message.executionRequests,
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
            },
          },
        };

        await hezeDb.executionPayloadEnvelope.put(hezeEnvelope.message.beaconBlockRoot, hezeEnvelope);
        const fromHot = (await hezeDb.executionPayloadEnvelope.get(
          hezeEnvelope.message.beaconBlockRoot
        )) as heze.SignedExecutionPayloadEnvelope | null;
        if (fromHot === null) throw Error("expected hot envelope");
        expect(ssz.heze.SignedExecutionPayloadEnvelope.equals(fromHot, hezeEnvelope)).toBe(true);

        await hezeDb.executionPayloadEnvelopeArchive.putBinary(
          10,
          encodeArchivedHeaderEnvelope(
            toSignedHeaderEnvelope(hezeEnvelope),
            ssz.heze.SignedExecutionPayloadHeaderEnvelope
          )
        );
        elServes([hezeEnvelope]);
        const hezeChain = {
          ...chain,
          config: hezeConfig,
          db: hezeDb,
          getParentExecutionRequests: BeaconChain.prototype.getParentExecutionRequests,
        } as unknown as IBeaconChain;

        const fromArchive = (await hezeChain.getExecutionPayloadEnvelope(
          10,
          toRootHex(hezeEnvelope.message.beaconBlockRoot)
        )) as heze.SignedExecutionPayloadEnvelope | null;
        if (fromArchive === null) throw Error("expected archived envelope");
        expect(ssz.heze.SignedExecutionPayloadEnvelope.equals(fromArchive, hezeEnvelope)).toBe(true);
      } finally {
        await closeHezeDb();
      }
    });
  });
});
