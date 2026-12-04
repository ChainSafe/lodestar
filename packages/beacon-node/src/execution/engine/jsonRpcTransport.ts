import {BitArray} from "@chainsafe/ssz";
import {ForkName, ForkSeq} from "@lodestar/params";
import {ColumnIndex, ExecutionPayload, ExecutionRequests, Root, RootHex, bellatrix} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {strip0xPrefix} from "@lodestar/utils";
import {
  BlobCellsAndProofs,
  ClientCode,
  ClientVersion,
  ForkchoiceUpdatedResult,
  PayloadAttributes,
  PayloadId,
  PayloadStatusResult,
  VersionedHashes,
} from "./interface.js";
import {IJsonRpcHttpClient, JsonRpcHttpClientEventEmitter, ReqOpts} from "./jsonRpcHttpClient.js";
import {GetPayloadResult, IEngineTransport} from "./transport.js";
import {
  BLOB_AND_PROOF_V2_RPC_BYTES,
  EngineApiRpcParamTypes,
  EngineApiRpcReturnTypes,
  ExecutionPayloadBodyV2,
  assertReqSizeLimit,
  deserializeBlobAndProofsV2,
  deserializeBlobAndProofsV2IntoBytes,
  deserializeBlobCellsAndProofsV1,
  deserializeExecutionPayloadBodyV2,
  deserializeInclusionList,
  parseExecutionPayload,
  serializeBeaconBlockRoot,
  serializeExecutionPayload,
  serializeExecutionRequests,
  serializeInclusionList,
  serializePayloadAttributes,
  serializeVersionedHashes,
} from "./types.js";
import {bytesToData, columnsToBitArray} from "./utils.js";

/**
 * Maximum number of version hashes that can be sent in a getBlobs request
 * Clients must support at least 128 versionedHashes, so we avoid sending more
 * https://github.com/ethereum/execution-apis/blob/main/src/engine/cancun.md#specification-3
 */
const MAX_VERSIONED_HASHES = 128;

// Define static options once to prevent extra allocations
const notifyNewPayloadOpts: ReqOpts = {routeId: "notifyNewPayload"};
const forkchoiceUpdatedOpts: ReqOpts = {routeId: "forkchoiceUpdated"};
const getPayloadOpts: ReqOpts = {routeId: "getPayload"};
const getPayloadBodiesByHashOpts: ReqOpts = {routeId: "getPayloadBodiesByHash"};
const getBlobsV2Opts: ReqOpts = {routeId: "getBlobsV2"};
const getBlobsV4Opts: ReqOpts = {routeId: "getBlobsV4"};
const getClientVersionOpts: ReqOpts = {routeId: "getClientVersion"};
const getInclusionListOpts: ReqOpts = {routeId: "getInclusionList"};
const exchangeCapabilitiesOpts: ReqOpts = {routeId: "exchangeCapabilities"};

/**
 * Legacy `engine_*` JSON-RPC methods
 * https://github.com/ethereum/execution-apis/tree/main/src/engine
 */
export class JsonRpcEngineTransport implements IEngineTransport {
  constructor(private readonly rpc: IJsonRpcHttpClient) {}

  get emitter(): JsonRpcHttpClientEventEmitter {
    return this.rpc.emitter;
  }

  async newPayload(
    fork: ForkName,
    executionPayload: ExecutionPayload,
    versionedHashes?: VersionedHashes,
    parentBeaconBlockRoot?: Root,
    executionRequests?: ExecutionRequests,
    inclusionListTransactions?: bellatrix.Transactions
  ): Promise<PayloadStatusResult> {
    const serializedExecutionPayload = serializeExecutionPayload(fork, executionPayload);

    if (ForkSeq[fork] >= ForkSeq.deneb) {
      if (versionedHashes === undefined) {
        throw Error(`versionedHashes required in notifyNewPayload for fork=${fork}`);
      }
      if (parentBeaconBlockRoot === undefined) {
        throw Error(`parentBlockRoot required in notifyNewPayload for fork=${fork}`);
      }

      const serializedVersionedHashes = serializeVersionedHashes(versionedHashes);
      const serializedParentBeaconBlockRoot = serializeBeaconBlockRoot(parentBeaconBlockRoot);

      if (ForkSeq[fork] >= ForkSeq.electra) {
        if (executionRequests === undefined) {
          throw Error(`executionRequests required in notifyNewPayload for fork=${fork}`);
        }
        if (ForkSeq[fork] >= ForkSeq.heze) {
          if (inclusionListTransactions === undefined) {
            throw Error(`inclusionListTransactions required in notifyNewPayload for fork=${fork}`);
          }
          const method = "engine_newPayloadV6";
          return this.rpc.fetchWithRetries<
            EngineApiRpcReturnTypes[typeof method],
            EngineApiRpcParamTypes[typeof method]
          >(
            {
              method,
              params: [
                serializedExecutionPayload,
                serializedVersionedHashes,
                serializedParentBeaconBlockRoot,
                serializeExecutionRequests(fork, executionRequests),
                serializeInclusionList(inclusionListTransactions),
              ],
            },
            notifyNewPayloadOpts
          );
        }
        const method = ForkSeq[fork] >= ForkSeq.gloas ? "engine_newPayloadV5" : "engine_newPayloadV4";
        return this.rpc.fetchWithRetries<EngineApiRpcReturnTypes[typeof method], EngineApiRpcParamTypes[typeof method]>(
          {
            method,
            params: [
              serializedExecutionPayload,
              serializedVersionedHashes,
              serializedParentBeaconBlockRoot,
              serializeExecutionRequests(fork, executionRequests),
            ],
          },
          notifyNewPayloadOpts
        );
      }

      const method = "engine_newPayloadV3";
      return this.rpc.fetchWithRetries<EngineApiRpcReturnTypes[typeof method], EngineApiRpcParamTypes[typeof method]>(
        {method, params: [serializedExecutionPayload, serializedVersionedHashes, serializedParentBeaconBlockRoot]},
        notifyNewPayloadOpts
      );
    }

    const method = ForkSeq[fork] >= ForkSeq.capella ? "engine_newPayloadV2" : "engine_newPayloadV1";
    return this.rpc.fetchWithRetries<EngineApiRpcReturnTypes[typeof method], EngineApiRpcParamTypes[typeof method]>(
      {method, params: [serializedExecutionPayload]},
      notifyNewPayloadOpts
    );
  }

  async forkchoiceUpdated(
    fork: ForkName,
    headBlockHash: RootHex,
    safeBlockHash: RootHex,
    finalizedBlockHash: RootHex,
    payloadAttributes?: PayloadAttributes,
    custodyColumns?: BitArray,
    signal?: AbortSignal
  ): Promise<ForkchoiceUpdatedResult> {
    const method =
      ForkSeq[fork] >= ForkSeq.heze
        ? "engine_forkchoiceUpdatedV5"
        : ForkSeq[fork] >= ForkSeq.gloas
          ? "engine_forkchoiceUpdatedV4"
          : ForkSeq[fork] >= ForkSeq.deneb
            ? "engine_forkchoiceUpdatedV3"
            : ForkSeq[fork] >= ForkSeq.capella
              ? "engine_forkchoiceUpdatedV2"
              : "engine_forkchoiceUpdatedV1";
    const payloadAttributesRpc = payloadAttributes ? serializePayloadAttributes(payloadAttributes) : undefined;
    // If we are just fcUing and not asking execution for payload, retry is not required
    // and we can move on, as the next fcU will be issued soon on the new slot
    const fcUReqOpts = payloadAttributes !== undefined ? forkchoiceUpdatedOpts : {...forkchoiceUpdatedOpts, retries: 0};

    const {payloadStatus, payloadId} = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes[typeof method],
      EngineApiRpcParamTypes[typeof method]
    >(
      {
        method,
        params:
          custodyColumns !== undefined && ForkSeq[fork] >= ForkSeq.gloas
            ? [
                {headBlockHash, safeBlockHash, finalizedBlockHash},
                payloadAttributesRpc,
                bytesToData(custodyColumns.uint8Array),
              ]
            : [{headBlockHash, safeBlockHash, finalizedBlockHash}, payloadAttributesRpc],
      },
      {...fcUReqOpts, signal}
    );

    return {payloadStatus, payloadId: payloadId && payloadId !== "0x" ? payloadId : null};
  }

  async getPayload(fork: ForkName, payloadId: PayloadId, signal?: AbortSignal): Promise<GetPayloadResult> {
    let method: keyof EngineApiRpcReturnTypes;
    switch (fork) {
      case ForkName.phase0:
      case ForkName.altair:
      case ForkName.bellatrix:
        method = "engine_getPayloadV1";
        break;
      case ForkName.capella:
        method = "engine_getPayloadV2";
        break;
      case ForkName.deneb:
        method = "engine_getPayloadV3";
        break;
      case ForkName.electra:
        method = "engine_getPayloadV4";
        break;
      case ForkName.fulu:
        method = "engine_getPayloadV5";
        break;
      default:
        method = "engine_getPayloadV6";
        break;
    }
    const payloadResponse = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes[typeof method],
      EngineApiRpcParamTypes[typeof method]
    >({method, params: [payloadId]}, {...getPayloadOpts, signal});
    return parseExecutionPayload(fork, payloadResponse);
  }

  async getPayloadBodiesByHashV2(blockHashes: RootHex[]): Promise<(ExecutionPayloadBodyV2 | null)[]> {
    const method = "engine_getPayloadBodiesByHashV2";
    assertReqSizeLimit(blockHashes.length, 32);
    const response = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes[typeof method],
      EngineApiRpcParamTypes[typeof method]
    >({method, params: [blockHashes]}, getPayloadBodiesByHashOpts);
    return response.map(deserializeExecutionPayloadBodyV2);
  }

  async getBlobsV2(versionedHashes: VersionedHashes, buffers?: Uint8Array[]): Promise<BlobAndProofV2[] | null> {
    assertReqSizeLimit(versionedHashes.length, MAX_VERSIONED_HASHES);
    const versionedHashesHex = versionedHashes.map(bytesToData);
    if (buffers) {
      // Callers preallocate one buffer per max blobs of the epoch, only the first entries are used
      if (buffers.length < versionedHashesHex.length) {
        throw Error(`Not enough buffers length=${buffers.length} versionedHashes=${versionedHashesHex.length}`);
      }

      for (const [i, buffer] of buffers.entries()) {
        if (buffer.length !== BLOB_AND_PROOF_V2_RPC_BYTES) {
          throw Error(`Invalid buffer[${i}] length=${buffer.length} expected=${BLOB_AND_PROOF_V2_RPC_BYTES}`);
        }
      }
    }

    const response = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes["engine_getBlobsV2"],
      EngineApiRpcParamTypes["engine_getBlobsV2"]
    >({method: "engine_getBlobsV2", params: [versionedHashesHex]}, getBlobsV2Opts);

    // engine_getBlobsV2 does not return partial responses. It returns null if any blob is not found
    if (response == null) {
      return null;
    }

    if (response.length !== versionedHashesHex.length) {
      throw Error(
        `Invalid engine_getBlobsV2 response length=${response.length} versionedHashes=${versionedHashesHex.length}`
      );
    }

    if (buffers) {
      // getBlobsV2() is designed to called once per slot so we expect to have buffers
      return response.map((data, i) => deserializeBlobAndProofsV2IntoBytes(data, buffers[i]));
    }

    return response.map(deserializeBlobAndProofsV2);
  }

  async getBlobsV4(
    versionedHashes: VersionedHashes,
    columns: ColumnIndex[]
  ): Promise<(BlobCellsAndProofs | null)[] | null> {
    assertReqSizeLimit(versionedHashes.length, MAX_VERSIONED_HASHES);
    const response = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes["engine_getBlobsV4"],
      EngineApiRpcParamTypes["engine_getBlobsV4"]
    >(
      {
        method: "engine_getBlobsV4",
        params: [versionedHashes.map(bytesToData), bytesToData(columnsToBitArray(columns).uint8Array)],
      },
      getBlobsV4Opts
    );

    if (response == null) {
      return null;
    }
    if (response.length !== versionedHashes.length) {
      throw Error(
        `Invalid engine_getBlobsV4 response length=${response.length} versionedHashes=${versionedHashes.length}`
      );
    }
    return response.map((entry) => (entry === null ? null : deserializeBlobCellsAndProofsV1(entry, columns.length)));
  }

  async exchangeCapabilities(methods: string[]): Promise<string[]> {
    const method = "engine_exchangeCapabilities";
    return this.rpc.fetchWithRetries<EngineApiRpcReturnTypes[typeof method], EngineApiRpcParamTypes[typeof method]>(
      {method, params: [methods]},
      exchangeCapabilitiesOpts
    );
  }

  async getClientVersion(clientVersion: ClientVersion): Promise<ClientVersion[]> {
    const method = "engine_getClientVersionV1";

    const response = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes[typeof method],
      EngineApiRpcParamTypes[typeof method]
    >({method, params: [{...clientVersion, commit: `0x${clientVersion.commit}`}]}, getClientVersionOpts);

    return response.map((cv) => {
      const code = cv.code in ClientCode ? ClientCode[cv.code as keyof typeof ClientCode] : ClientCode.XX;
      return {code, name: cv.name, version: cv.version, commit: strip0xPrefix(cv.commit)};
    });
  }

  async getInclusionList(): Promise<bellatrix.Transactions> {
    const method = "engine_getInclusionListV1";
    const response = await this.rpc.fetchWithRetries<
      EngineApiRpcReturnTypes[typeof method],
      EngineApiRpcParamTypes[typeof method]
    >({method, params: []}, getInclusionListOpts);
    return deserializeInclusionList(response);
  }
}
