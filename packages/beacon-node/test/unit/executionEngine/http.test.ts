import {fastify} from "fastify";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {Logger} from "@lodestar/logger";
import {BYTES_PER_FIELD_ELEMENT, CELLS_PER_EXT_BLOB, FIELD_ELEMENTS_PER_BLOB, ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {defaultExecutionEngineHttpOpts} from "../../../src/execution/engine/http.js";
import {
  BLOB_BYTES,
  PROOF_BYTES,
  parseExecutionPayload,
  serializeExecutionPayload,
  serializeExecutionPayloadBodyV2,
} from "../../../src/execution/engine/types.js";
import {RpcPayload} from "../../../src/execution/engine/utils.js";
import {ExecutionPayloadStatus, IExecutionEngine, initializeExecutionEngine} from "../../../src/execution/index.js";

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

    const res = await executionEngine.getPayloadBodiesByHashV2(reqBlockHashes, ForkName.gloas);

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
    const buffers = [new Uint8Array(BLOB_BYTES), new Uint8Array(BLOB_BYTES)];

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
    // proofs are stored in cached sidecars, they must not alias the pooled buffer reused by the next getBlobsV2
    expect(res?.[0].proofs[0].buffer).not.toBe(buffers[0].buffer);
  });

  it("getBlobsV2 rejects preallocated buffers that are not exactly one blob", async () => {
    const versionedHash = Uint8Array.from(Buffer.from("01".repeat(32), "hex"));
    const blobAndProofsBytes = BLOB_BYTES + PROOF_BYTES * CELLS_PER_EXT_BLOB;
    for (const length of [BLOB_BYTES - 1, blobAndProofsBytes]) {
      await expect(
        executionEngine.getBlobs(ForkName.fulu, [versionedHash], [new Uint8Array(length)]),
        `buffer length ${length}`
      ).rejects.toThrow("Invalid buffer[0]");
    }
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

describe("ExecutionEngine / http / a newPayload call that does not complete", () => {
  const REQUEST_TIMEOUT_MS = 50;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const server = fastify({logger: false});
    // Answers nothing but the client version within the request timeout
    server.post("/", async (req) => {
      if ((req.body as RpcPayload).method === "engine_getClientVersionV1") return [];
      await new Promise((resolve) => setTimeout(resolve, 20 * REQUEST_TIMEOUT_MS));
      return {};
    });
    baseUrl = await server.listen({port: 0});
    closeServer = () => server.close();
  });
  afterAll(async () => closeServer());

  function notifyNewPayload(signal: AbortSignal): ReturnType<IExecutionEngine["notifyNewPayload"]> {
    const engine = initializeExecutionEngine(
      {mode: "http", urls: [baseUrl], retries: 0, retryDelay: 0, timeout: REQUEST_TIMEOUT_MS},
      {signal, logger: console as unknown as Logger}
    );
    const payload = ssz.bellatrix.ExecutionPayload.defaultValue();
    return engine.notifyNewPayload(ForkName.bellatrix, payload);
  }

  it("tells a call that reached its timeout", async () => {
    const controller = new AbortController();
    const result = await notifyNewPayload(controller.signal);
    controller.abort();
    expect(result).toMatchObject({status: ExecutionPayloadStatus.UNAVAILABLE, callFailure: "timeout"});
  });

  it("tells a call the full queue refused, which was never sent", async () => {
    const controller = new AbortController();
    const engine = initializeExecutionEngine(
      {mode: "http", urls: [baseUrl], retries: 0, retryDelay: 0, timeout: REQUEST_TIMEOUT_MS},
      {signal: controller.signal, logger: console as unknown as Logger}
    );
    const payload = ssz.bellatrix.ExecutionPayload.defaultValue();
    const calls = Array.from({length: 200}, () => engine.notifyNewPayload(ForkName.bellatrix, payload));
    controller.abort();
    const failures = (await Promise.all(calls)).map((result) => ("callFailure" in result ? result.callFailure : null));
    expect(failures).toContain("queue_full");
    expect(new Set(failures)).toEqual(new Set(["aborted", "queue_full"]));
  });

  it("tells a call that was aborted", async () => {
    const controller = new AbortController();
    const pending = notifyNewPayload(controller.signal);
    setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS / 5);
    expect(await pending).toMatchObject({status: ExecutionPayloadStatus.UNAVAILABLE, callFailure: "aborted"});
  });
});
