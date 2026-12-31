import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {beforeAll, describe, expect, it} from "vitest";
import {toHexString} from "@chainsafe/ssz";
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
