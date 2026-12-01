import {fastify} from "fastify";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {SerializedList} from "@chainsafe/ssz";
import {Logger} from "@lodestar/logger";
import {
  BYTES_PER_FIELD_ELEMENT,
  CELLS_PER_EXT_BLOB,
  FIELD_ELEMENTS_PER_BLOB,
  ForkName,
  INCLUSION_LIST_COMMITTEE_SIZE,
} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {defaultExecutionEngineHttpOpts} from "../../../src/execution/engine/http.js";
import {
  BLOB_AND_PROOF_V2_RPC_BYTES,
  parseExecutionPayload,
  serializeExecutionPayload,
  serializeExecutionPayloadBodyV2,
} from "../../../src/execution/engine/types.js";
import {RpcPayload} from "../../../src/execution/engine/utils.js";
import {IExecutionEngine, initializeExecutionEngine} from "../../../src/execution/index.js";

describe("ExecutionEngine / http", () => {
  const afterCallbacks: (() => Promise<void> | void)[] = [];
  afterAll(async () => {
    while (afterCallbacks.length > 0) {
      const callback = afterCallbacks.pop();
      if (callback) await callback();
    }
  });

  let executionEngine: IExecutionEngine;
  let returnValue: unknown = {};
  let reqJsonRpcPayload: unknown = {};

  beforeAll(async () => {
    const controller = new AbortController();
    const server = fastify({logger: false});

    server.post("/", async (req) => {
      if ((req.body as RpcPayload).method === "engine_getClientVersionV1") {
        // Ignore client version requests
        return [];
      }
      reqJsonRpcPayload = req.body;
      delete (reqJsonRpcPayload as {id?: number}).id;
      return returnValue;
    });

    afterCallbacks.push(async () => {
      controller.abort();
      await server.close();
    });

    const baseUrl = await server.listen({port: 0});

    executionEngine = initializeExecutionEngine(
      {
        mode: "http",
        urls: [baseUrl],
        retries: defaultExecutionEngineHttpOpts.retries,
        retryDelay: defaultExecutionEngineHttpOpts.retryDelay,
      },
      {signal: controller.signal, logger: console as unknown as Logger}
    );
  });

  it("getPayload", async () => {
    /**
     * curl -X POST -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","method":"engine_getPayload","params":["0x0"],"id":67}' http://localhost:8545
     */

    const request = {jsonrpc: "2.0", method: "engine_getPayloadV1", params: ["0x0"]};
    const response = {
      jsonrpc: "2.0",
      id: 67,
      result: {
        blockHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174",
        parentHash: "0xa0513a503d5bd6e89a144c3268e5b7e9da9dbf63df125a360e3950a7d0d67131",
        feeRecipient: "0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b",
        stateRoot: "0xca3149fa9e37db08d1cd49c9061db1002ef1cd58db2210f2115c8c989b2bdf45",
        receiptsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
        logsBloom:
          "0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        prevRandao: "0x0000000000000000000000000000000000000000000000000000000000000000",
        blockNumber: "0x1",
        gasLimit: "0x989680",
        gasUsed: "0x0",
        timestamp: "0x5",
        extraData: "0x",
        baseFeePerGas: "0x7",
        transactions: [],
      },
    };
    returnValue = response;

    const payloadWithValue = await executionEngine.getPayload(ForkName.bellatrix, "0x0");
    const payload = payloadWithValue.executionPayload;

    expect(serializeExecutionPayload(ForkName.bellatrix, payload)).toEqual(response.result);
    expect(reqJsonRpcPayload).toEqual(request);
  });

  it("notifyNewPayload", async () => {
    /**
     * curl -X POST -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","method":"engine_newPayloadV1","params":[{"blockHash":"0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174","parentHash":"0xa0513a503d5bd6e89a144c3268e5b7e9da9dbf63df125a360e3950a7d0d67131","coinbase":"0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b","stateRoot":"0xca3149fa9e37db08d1cd49c9061db1002ef1cd58db2210f2115c8c989b2bdf45","receiptRoot":"0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421","logsBloom":"0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000","prevRandao":"0x0000000000000000000000000000000000000000000000000000000000000000","blockNumber":"0x1","gasLimit":"0x989680","gasUsed":"0x0","timestamp":"0x5","extraData":"0x","baseFeePerGas":"0x7","transactions":[]}],"id":67}' http://localhost:8545
     */

    const request = {
      jsonrpc: "2.0",
      method: "engine_newPayloadV1",
      params: [
        {
          blockHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174",
          parentHash: "0xa0513a503d5bd6e89a144c3268e5b7e9da9dbf63df125a360e3950a7d0d67131",
          feeRecipient: "0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b",
          stateRoot: "0xca3149fa9e37db08d1cd49c9061db1002ef1cd58db2210f2115c8c989b2bdf45",
          receiptsRoot: "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
          logsBloom:
            "0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
          prevRandao: "0x0000000000000000000000000000000000000000000000000000000000000000",
          blockNumber: "0x1",
          gasLimit: "0x989680",
          gasUsed: "0x0",
          timestamp: "0x5",
          extraData: "0x",
          baseFeePerGas: "0x7",
          transactions: [],
        },
      ],
    };
    returnValue = {
      jsonrpc: "2.0",
      id: 67,
      result: {status: "VALID", latestValidHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174"},
    };

    const {status} = await executionEngine.notifyNewPayload(
      ForkName.bellatrix,
      parseExecutionPayload(ForkName.bellatrix, request.params[0]).executionPayload
    );

    expect(status).toBe("VALID");
    expect(reqJsonRpcPayload).toEqual(request);
  });

  it("notifyForkchoiceUpdate", async () => {
    /**
     *  curl -X POST -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","method":"engine_forkchoiceUpdated","params":[{"headBlockHash":"0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174", "finalizedBlockHash":"0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174"}],"id":67}' http://localhost:8545
     */
    const forkChoiceHeadData = {
      headBlockHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174",
      safeBlockHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174",
      finalizedBlockHash: "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174",
    };

    const request = {
      jsonrpc: "2.0",
      method: "engine_forkchoiceUpdatedV1",
      params: [forkChoiceHeadData, null],
    };
    returnValue = {
      jsonrpc: "2.0",
      id: 67,
      result: {payloadStatus: {status: "VALID", latestValidHash: null, validationError: null}, payloadId: "0x"},
    };

    await executionEngine.notifyForkchoiceUpdate(
      ForkName.bellatrix,
      forkChoiceHeadData.headBlockHash,
      forkChoiceHeadData.safeBlockHash,
      forkChoiceHeadData.finalizedBlockHash
    );

    expect(reqJsonRpcPayload).toEqual(request);
  });

  it("notifyForkchoiceUpdate returns an INVALID verdict with its latestValidHash", async () => {
    const headBlockHash = "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174";
    const latestValidHash = "0x05a771b000000000000000000000000000000000000000000000000000000a05";
    returnValue = {
      jsonrpc: "2.0",
      id: 67,
      result: {
        payloadStatus: {status: "INVALID", latestValidHash, validationError: "HeaderGasUsedMismatch"},
        payloadId: null,
      },
    };

    const result = await executionEngine.notifyForkchoiceUpdate(
      ForkName.bellatrix,
      headBlockHash,
      headBlockHash,
      headBlockHash
    );

    expect(result).toEqual({
      payloadStatus: {status: "INVALID", latestValidHash, validationError: "HeaderGasUsedMismatch"},
      payloadId: null,
    });
  });

  describe("heze inclusion lists and omission claims", () => {
    const hash = "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174";
    const transaction = Uint8Array.of(0x02, 0xaa, 0xbb);
    // Committee position 1 holds a list, every other position is empty
    const inclusionLists = Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, (_, i) =>
      SerializedList.fromArray(i === 1 ? [transaction, transaction] : [])
    );
    const inclusionListsRpc = inclusionLists.map((_, i) => (i === 1 ? ["0x02aabb", "0x02aabb"] : []));
    const omissionClaims = [
      {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 0n},
      {transactionHash: new Uint8Array(32).fill(0x11), evaluationIndex: 2n ** 64n - 1n},
    ];
    const omissionClaimsRpc = [
      {transactionHash: `0x${"11".repeat(32)}`, evaluationIndex: "0x0"},
      {transactionHash: `0x${"11".repeat(32)}`, evaluationIndex: "0xffffffffffffffff"},
    ];

    it("notifyNewPayload sends separate inclusion lists and the claims unchanged, and returns the verdict", async () => {
      returnValue = {
        jsonrpc: "2.0",
        id: 67,
        result: {status: "VALID", latestValidHash: hash, validationError: null, inclusionListSatisfied: false},
      };

      const result = await executionEngine.notifyNewPayload(
        ForkName.heze,
        ssz.heze.ExecutionPayload.defaultValue(),
        [],
        new Uint8Array(32),
        ssz.heze.ExecutionRequests.defaultValue(),
        {inclusionLists, omissionClaims}
      );

      expect(reqJsonRpcPayload).toMatchObject({method: "engine_newPayloadV6"});
      const params = (reqJsonRpcPayload as {params: unknown[]}).params;
      expect(params).toHaveLength(6);
      expect(params[4]).toEqual(inclusionListsRpc);
      expect(params[5]).toEqual(omissionClaimsRpc);
      expect(result).toMatchObject({status: "VALID", inclusionListSatisfied: false});
    });

    it("notifyNewPayload reports no verdict while the engine is syncing", async () => {
      returnValue = {
        jsonrpc: "2.0",
        id: 67,
        result: {status: "SYNCING", latestValidHash: null, validationError: null, inclusionListSatisfied: null},
      };

      const result = await executionEngine.notifyNewPayload(
        ForkName.heze,
        ssz.heze.ExecutionPayload.defaultValue(),
        [],
        new Uint8Array(32),
        ssz.heze.ExecutionRequests.defaultValue(),
        {inclusionLists, omissionClaims: []}
      );

      expect(result).toEqual({status: "SYNCING", latestValidHash: null, validationError: null});
    });

    it("notifyNewPayload requires the inclusion list check inputs", async () => {
      await expect(
        executionEngine.notifyNewPayload(
          ForkName.heze,
          ssz.heze.ExecutionPayload.defaultValue(),
          [],
          new Uint8Array(32),
          ssz.heze.ExecutionRequests.defaultValue()
        )
      ).rejects.toThrow("inclusionListCheck required");
    });

    it("notifyForkchoiceUpdate sends the inclusion lists in the payload attributes", async () => {
      returnValue = {
        jsonrpc: "2.0",
        id: 67,
        result: {payloadStatus: {status: "VALID", latestValidHash: hash, validationError: null}, payloadId: "0x01"},
      };

      await executionEngine.notifyForkchoiceUpdate(ForkName.heze, hash, hash, hash, {
        timestamp: 1,
        prevRandao: new Uint8Array(32),
        suggestedFeeRecipient: `0x${"00".repeat(20)}`,
        withdrawals: [],
        parentBeaconBlockRoot: new Uint8Array(32),
        slotNumber: 1,
        targetGasLimit: 30_000_000n,
        inclusionLists,
      });

      expect(reqJsonRpcPayload).toMatchObject({method: "engine_forkchoiceUpdatedV5"});
      const [, attributes] = (reqJsonRpcPayload as {params: [unknown, {inclusionLists: unknown}]}).params;
      expect(attributes.inclusionLists).toEqual(inclusionListsRpc);
      expect(attributes).not.toHaveProperty("inclusionListTransactions");
    });

    it("getPayload uses engine_getPayloadV7 and returns the omission claims", async () => {
      returnValue = {
        jsonrpc: "2.0",
        id: 67,
        result: {
          executionPayload: serializeExecutionPayload(ForkName.heze, ssz.heze.ExecutionPayload.defaultValue()),
          blockValue: "0x1",
          blobsBundle: {commitments: [], blobs: [], proofs: []},
          shouldOverrideBuilder: false,
          executionRequests: [],
          omissionClaims: omissionClaimsRpc,
        },
      };

      const result = await executionEngine.getPayload(ForkName.heze, "0x01");

      expect(reqJsonRpcPayload).toMatchObject({method: "engine_getPayloadV7", params: ["0x01"]});
      expect(result.omissionClaims).toEqual(omissionClaims);
    });
  });

  it("getPayloadBodiesByHashV2", async () => {
    const hash = "0xb084c10440f05f5a23a55d1d7ebcb1b3892935fb56f23cdc9a7f42c348eed174";
    const response = {
      jsonrpc: "2.0",
      id: 67,
      result: [
        {
          transactions: [hash, hash],
          withdrawals: [
            {
              index: "0x0",
              validatorIndex: "0xffff",
              address: "0x0200000000000000000000000000000000000000",
              amount: "0x7b",
            },
          ],
          blockAccessList: "0xc0",
        },
        null, // null returned for missing blocks
        {
          transactions: [hash],
          withdrawals: [],
          blockAccessList: null, // pruned by the EL (EIP-7928 retention) or pre-Amsterdam block
        },
      ],
    };
    const reqBlockHashes = [hash, `${hash.slice(0, -3)}111`, `${hash.slice(0, -3)}000`];

    returnValue = response;

    const res = await executionEngine.getPayloadBodiesByHashV2(reqBlockHashes);

    expect(reqJsonRpcPayload).toEqual({
      jsonrpc: "2.0",
      method: "engine_getPayloadBodiesByHashV2",
      params: [reqBlockHashes],
    });
    expect(res.map(serializeExecutionPayloadBodyV2)).toEqual(response.result);
    expect(res[2]?.blockAccessList).toBeNull();
  });

  it("getBlobsV2 with more preallocated buffers than versioned hashes", async () => {
    const blob = new Uint8Array(BYTES_PER_FIELD_ELEMENT * FIELD_ELEMENTS_PER_BLOB);
    blob[0] = 0x11;
    const proofs = Array.from({length: CELLS_PER_EXT_BLOB}, () => `0x${"cc".repeat(48)}`);
    const versionedHash = `0x${"01".repeat(32)}`;
    returnValue = {jsonrpc: "2.0", id: 67, result: [{blob: toHex(blob), proofs}]};
    // GetBlobsTracker preallocates one buffer per max blobs of the epoch, not per requested hash
    const buffers = [new Uint8Array(BLOB_AND_PROOF_V2_RPC_BYTES), new Uint8Array(BLOB_AND_PROOF_V2_RPC_BYTES)];

    const res = await executionEngine.getBlobs(
      ForkName.fulu,
      [Uint8Array.from(Buffer.from(versionedHash.slice(2), "hex"))],
      buffers
    );

    expect(reqJsonRpcPayload).toEqual({jsonrpc: "2.0", method: "engine_getBlobsV2", params: [[versionedHash]]});
    expect(res?.length).toBe(1);
    expect(res?.[0].blob.buffer).toBe(buffers[0].buffer);
    expect(res?.[0].blob[0]).toBe(0x11);
    expect(res?.[0].proofs.length).toBe(CELLS_PER_EXT_BLOB);
  });

  it("error - unknown payload", async () => {
    /**
     * curl -X POST -H "Content-Type: application/json" --data '{"jsonrpc":"2.0","method":"engine_getPayload","params":["0x123"],"id":67}' http://localhost:8545
     */

    const request = {jsonrpc: "2.0", method: "engine_getPayload", params: ["0x123"]};
    const response = {jsonrpc: "2.0", id: 67, error: {code: 5, message: "unknown payload"}};
    returnValue = response;

    await expect(executionEngine.getPayload(ForkName.bellatrix, request.params[0])).rejects.toThrow(
      "JSON RPC error: unknown payload, engine_getPayload"
    );
  });
});
