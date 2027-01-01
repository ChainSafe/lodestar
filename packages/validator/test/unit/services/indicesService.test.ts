import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {beforeAll, describe, expect, it} from "vitest";
import {fromHexString, toHexString} from "@chainsafe/ssz";
import {SecretKey} from "@lodestar/native/blst";
import {FAR_FUTURE_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {IndicesService} from "../../../src/services/indices.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {testLogger} from "../../utils/logger.js";

describe("IndicesService", () => {
  const logger = testLogger();
  const api = getApiClientStub();

  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  beforeAll(() => {
    const secretKeys = [
      SecretKey.fromBytes(toBufferBE(BigInt(98), 32)),
      SecretKey.fromBytes(toBufferBE(BigInt(99), 32)),
    ];
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());
  });

  it("Should remove pubkey", async () => {
    const indicesService = new IndicesService(logger, api, null);
    const firstValidatorIndex = 0;
    const secondValidatorIndex = 1;

    const pubkey1 = toHexString(pubkeys[firstValidatorIndex]);
    const pubkey2 = toHexString(pubkeys[secondValidatorIndex]);

    indicesService.index2pubkey.set(firstValidatorIndex, pubkey1);
    indicesService.index2pubkey.set(secondValidatorIndex, pubkey2);

    indicesService.pubkey2index.set(pubkey1, firstValidatorIndex);
    indicesService.pubkey2index.set(pubkey2, secondValidatorIndex);

    // remove pubkey2
    indicesService.removeForKey(pubkey2);

    expect(Object.fromEntries(indicesService.index2pubkey)).toEqual({
      "0": `${pubkey1}`,
    });

    expect(Object.fromEntries(indicesService.pubkey2index)).toEqual({
      [`${pubkey1}`]: 0,
    });
  });

  /** Polls with the key at `head` and `finalized` of these states, null if it has no validator there */
  async function poll(
    service: IndicesService,
    pubkey: string,
    head: number | null,
    finalized: number | null
  ): Promise<number[]> {
    api.beacon.postStateValidators.mockReset();
    api.beacon.postStateValidators.mockImplementation(async ({stateId}) => {
      const index = stateId === "finalized" ? finalized : head;
      const validator = {...ssz.phase0.Validator.defaultValue(), pubkey: fromHexString(pubkey)};
      return mockApiResponse({
        data: index === null ? [] : [{index, balance: 0, status: "active_ongoing" as const, validator}],
        meta: {executionOptimistic: false, finalized: false},
      });
    });
    return service.pollValidatorIndices([pubkey]);
  }

  it("requests a BLS key until it has an index, and never from the finalized state", async () => {
    const service = new IndicesService(logger, api, null);
    const pubkey = toHexString(pubkeys[0]);
    expect(await poll(service, pubkey, null, null)).toEqual([]);
    expect(await poll(service, pubkey, 40, null)).toEqual([40]);
    expect(api.beacon.postStateValidators).toHaveBeenCalledExactlyOnceWith({stateId: "head", validatorIds: [pubkey]});
    expect(await poll(service, pubkey, 41, null)).toEqual([]);
    expect(api.beacon.postStateValidators).not.toHaveBeenCalled();
    expect(service.getValidatorIndex(pubkey)).toBe(40);
  });

  describe("the index of an XMSS key can differ between branches until the Izar fork is finalized", () => {
    const pubkey = `0x${"00".repeat(8)}${"42".repeat(40)}`;

    it("finds the index of a loaded key once it exists, and corrects it after a reorg", async () => {
      const service = new IndicesService(logger, api, null);
      expect(await poll(service, pubkey, null, null)).toEqual([]);
      expect(await poll(service, pubkey, 40, null)).toEqual([40]);
      expect(await poll(service, pubkey, 40, null)).toEqual([]);
      expect(await poll(service, pubkey, 41, null)).toEqual([41]);
      expect(service.getValidatorIndex(pubkey)).toBe(41);
      expect(service.getAllLocalIndices()).toEqual([41]);
    });

    it("drops the index of an abandoned branch", async () => {
      const service = new IndicesService(logger, api, null);
      await poll(service, pubkey, 40, null);
      expect(await poll(service, pubkey, null, null)).toEqual([]);
      expect(service.getValidatorIndex(pubkey)).toBeUndefined();
      expect(service.getAllLocalIndices()).toEqual([]);
    });

    it("stops requesting an index that is finalized, not one that the finalized state has elsewhere", async () => {
      const service = new IndicesService(logger, api, null);
      await poll(service, pubkey, 40, 41);
      await poll(service, pubkey, 41, 41);
      expect(api.beacon.postStateValidators).toHaveBeenCalledTimes(2);
      await poll(service, pubkey, null, null);
      expect(api.beacon.postStateValidators).not.toHaveBeenCalled();
      expect(service.getValidatorIndex(pubkey)).toBe(41);
    });
  });

  it("Should not store the index of a validator without an activation epoch", async () => {
    const indicesService = new IndicesService(logger, api, null);
    const pubkey = toHexString(pubkeys[0]);

    const pollWith = (index: number, activationEpoch: number): Promise<number[]> => {
      const validator = {...ssz.phase0.Validator.defaultValue(), pubkey: pubkeys[0], activationEpoch};
      api.beacon.postStateValidators.mockResolvedValue(
        mockApiResponse({
          data: [{index, balance: 0, status: "pending_queued", validator}],
          meta: {executionOptimistic: false, finalized: false},
        })
      );
      return indicesService.pollValidatorIndices([pubkey]);
    };

    expect(await pollWith(385, FAR_FUTURE_EPOCH)).toEqual([]);
    expect(indicesService.getAllLocalIndices()).toEqual([]);

    // Index is different after a reorg
    expect(await pollWith(384, 20)).toEqual([384]);
    expect(indicesService.getValidatorIndex(pubkey)).toBe(384);
  });
});
