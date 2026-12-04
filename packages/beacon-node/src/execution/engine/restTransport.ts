import {BitArray, Type} from "@chainsafe/ssz";
import {CELLS_PER_EXT_BLOB, ForkName, ForkSeq, isForkPostBellatrix} from "@lodestar/params";
import {
  ColumnIndex,
  ExecutionPayload,
  ExecutionRequests,
  Root,
  RootHex,
  bellatrix,
  capella,
  deneb,
  electra,
  gloas,
} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {EndTimer, LodestarError, fromHex, strip0xPrefix, toHex, toRootHex} from "@lodestar/utils";
import {isValidBlobVersionedHashes} from "./blobVersionedHashes.js";
import {
  BlobCellsAndProofs,
  ClientCode,
  ClientVersion,
  ExecutionPayloadStatus,
  ForkchoiceUpdatedResult,
  PayloadAttributes,
  PayloadId,
  PayloadStatusResult,
  VersionedHashes,
} from "./interface.js";
import {JsonRpcHttpClientEventEmitter, ReqOpts} from "./jsonRpcHttpClient.js";
import {EngineRestHttpClient, EngineRestResponseError} from "./restHttpClient.js";
import {
  BlobsRequest,
  BlobsV2Response,
  BlobsV4Request,
  BlobsV4Response,
  BodiesByHashRequest,
  BodiesResponseBellatrix,
  BodiesResponseCapella,
  BodiesResponseGloas,
  BuiltPayloadBellatrix,
  BuiltPayloadCapella,
  BuiltPayloadDeneb,
  BuiltPayloadElectra,
  BuiltPayloadFulu,
  BuiltPayloadGloas,
  ExecutionForkName,
  ExecutionPayloadEnvelopeBellatrix,
  ExecutionPayloadEnvelopeCapella,
  ExecutionPayloadEnvelopeDeneb,
  ExecutionPayloadEnvelopeElectra,
  ExecutionPayloadEnvelopeGloas,
  ForkchoiceUpdateBellatrix,
  ForkchoiceUpdateCapella,
  ForkchoiceUpdateDeneb,
  ForkchoiceUpdateGloas,
  ForkchoiceUpdateResponse,
  MAX_BLOBS_REQUEST,
  MAX_BODIES_REQUEST,
  PayloadStatus,
  PayloadStatusCode,
  PayloadStatusSsz,
  executionForkName,
} from "./sszTypes.js";
import {GetPayloadResult, IEngineTransport} from "./transport.js";
import {EngineTransportMetrics} from "./transportMetrics.js";
import {
  ExecutionPayloadBodyV2,
  assertReqSizeLimit,
  deserializeExecutionRequestsFromBytes,
  serializeExecutionRequestsToBytes,
} from "./types.js";
import {columnsToBitArray} from "./utils.js";

export type EngineCapabilities = {
  supportedForks: Set<string>;
  blobsRevisions: Set<string>;
  limits: {bodiesMaxCount: number; blobsMaxVersionedHashes: number; payloadMaxBytes: number};
};

const DEFAULT_LIMITS: EngineCapabilities["limits"] = {
  bodiesMaxCount: MAX_BODIES_REQUEST,
  blobsMaxVersionedHashes: MAX_BLOBS_REQUEST,
  payloadMaxBytes: 2 ** 26,
};

/** Payload ids are opaque `Bytes8` tokens, hex encoded in the `GET /payloads/{payloadId}` path */
const PAYLOAD_ID_REGEX = /^0x[0-9a-fA-F]{16}$/;

const textDecoder = new TextDecoder();

// Same route ids as the JSON-RPC transport so client metrics stay comparable across transports
const notifyNewPayloadOpts: ReqOpts = {routeId: "notifyNewPayload"};
const forkchoiceUpdatedOpts: ReqOpts = {routeId: "forkchoiceUpdated"};
const getPayloadOpts: ReqOpts = {routeId: "getPayload"};
const getPayloadBodiesByHashOpts: ReqOpts = {routeId: "getPayloadBodiesByHash"};
const getBlobsV2Opts: ReqOpts = {routeId: "getBlobsV2"};
const getBlobsV4Opts: ReqOpts = {routeId: "getBlobsV4"};
const getClientVersionOpts: ReqOpts = {routeId: "getClientVersion"};
const getCapabilitiesOpts: ReqOpts = {routeId: "getCapabilities", retries: 0};

export function toExecutionForkName(fork: ForkName): ExecutionForkName {
  const name = isForkPostBellatrix(fork) ? executionForkName[fork] : null;
  if (name === null) {
    throw Error(`No execution fork name for fork=${fork}`);
  }
  return name;
}

/** The header format is not pinned by the spec, the JSON `ClientVersionV1` shape is what ELs parse today */
export function formatClientVersionHeader(clientVersion: ClientVersion): string {
  return JSON.stringify({...clientVersion, commit: `0x${clientVersion.commit}`});
}

/**
 * REST engine API with SSZ encoded bodies
 * https://github.com/ethereum/execution-apis/blob/main/src/engine/refactor.md
 */
export class RestEngineTransport implements IEngineTransport {
  private limits = DEFAULT_LIMITS;

  constructor(
    private readonly client: EngineRestHttpClient,
    private readonly metrics?: EngineTransportMetrics | null
  ) {}

  get emitter(): JsonRpcHttpClientEventEmitter {
    return this.client.emitter;
  }

  /** Does not emit client events, a missing REST API must not be mistaken for an unhealthy engine */
  async getCapabilities(): Promise<EngineCapabilities> {
    const {body} = await this.client.requestWithRetries(
      {method: "GET", path: "/capabilities", responseType: "json"},
      getCapabilitiesOpts
    );
    const capabilities = parseJson(body, "getCapabilities", this.metrics);
    if (
      !isRecord(capabilities) ||
      !Array.isArray(capabilities.supported_forks) ||
      !capabilities.supported_forks.every(isString)
    ) {
      throw new EngineRestResponseError("getCapabilities", "supported_forks must be an array of strings");
    }
    const versioned = capabilities.independently_versioned;
    if (versioned !== undefined && !isRecord(versioned)) {
      throw new EngineRestResponseError("getCapabilities", "independently_versioned must be an object");
    }
    const blobs = versioned?.blobs ?? [];
    if (!Array.isArray(blobs) || !blobs.every(isString)) {
      throw new EngineRestResponseError("getCapabilities", "blobs revisions must be an array of strings");
    }
    const advertisedLimits = capabilities.limits;
    if (advertisedLimits !== undefined && !isRecord(advertisedLimits)) {
      throw new EngineRestResponseError("getCapabilities", "limits must be an object");
    }
    const limits = {...DEFAULT_LIMITS};
    for (const [key, name] of [
      ["bodies.max_count", "bodiesMaxCount"],
      ["blobs.max_versioned_hashes", "blobsMaxVersionedHashes"],
      ["payload.max_bytes", "payloadMaxBytes"],
    ] as const) {
      const value = advertisedLimits?.[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new EngineRestResponseError("getCapabilities", `${key} must be a positive integer`);
      }
      limits[name] = Math.min(value, DEFAULT_LIMITS[name]);
    }
    this.limits = limits;
    return {
      supportedForks: new Set(capabilities.supported_forks.map((fork) => fork.toLowerCase())),
      blobsRevisions: new Set(blobs.map((rev) => rev.toLowerCase())),
      limits,
    };
  }

  async newPayload(
    fork: ForkName,
    executionPayload: ExecutionPayload,
    versionedHashes?: VersionedHashes,
    parentBeaconBlockRoot?: Root,
    executionRequests?: ExecutionRequests
  ): Promise<PayloadStatusResult> {
    let body: Uint8Array;
    if (ForkSeq[fork] >= ForkSeq.deneb) {
      if (parentBeaconBlockRoot === undefined) {
        throw Error(`parentBlockRoot required in notifyNewPayload for fork=${fork}`);
      }
      if (versionedHashes === undefined) {
        throw Error(`versionedHashes required in notifyNewPayload for fork=${fork}`);
      }
      // The envelope omits the expected hashes, so the EL cannot run Deneb is_valid_versioned_hashes
      if (!isValidBlobVersionedHashes(executionPayload.transactions, versionedHashes)) {
        return {
          status: ExecutionPayloadStatus.INVALID,
          latestValidHash: null,
          validationError: "Payload blob versioned hashes do not match the beacon commitments",
        };
      }

      if (ForkSeq[fork] >= ForkSeq.electra) {
        if (executionRequests === undefined) {
          throw Error(`executionRequests required in notifyNewPayload for fork=${fork}`);
        }
        const requests = serializeExecutionRequestsToBytes(fork, executionRequests);
        body =
          ForkSeq[fork] >= ForkSeq.gloas
            ? ExecutionPayloadEnvelopeGloas.serialize({
                payload: executionPayload as gloas.ExecutionPayload,
                parentBeaconBlockRoot,
                executionRequests: requests,
              })
            : ExecutionPayloadEnvelopeElectra.serialize({
                payload: executionPayload as electra.ExecutionPayload,
                parentBeaconBlockRoot,
                executionRequests: requests,
              });
      } else {
        body = ExecutionPayloadEnvelopeDeneb.serialize({
          payload: executionPayload as deneb.ExecutionPayload,
          parentBeaconBlockRoot,
        });
      }
    } else if (ForkSeq[fork] >= ForkSeq.capella) {
      body = ExecutionPayloadEnvelopeCapella.serialize({payload: executionPayload as capella.ExecutionPayload});
    } else {
      body = ExecutionPayloadEnvelopeBellatrix.serialize({payload: executionPayload});
    }

    if (body.length > this.limits.payloadMaxBytes) {
      throw new LodestarError({
        code: "ENGINE_REST_REQUEST_TOO_LARGE",
        size: body.length,
        limit: this.limits.payloadMaxBytes,
      });
    }

    const res = await this.client.request(
      {method: "POST", path: "/payloads", executionFork: toExecutionForkName(fork), body, responseType: "ssz"},
      notifyNewPayloadOpts
    );
    return toPayloadStatusResult(deserializeResponse(PayloadStatus, res.body, "notifyNewPayload", this.metrics));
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
    const forkchoiceState = {
      headBlockHash: fromHex(headBlockHash),
      safeBlockHash: fromHex(safeBlockHash),
      finalizedBlockHash: fromHex(finalizedBlockHash),
    };

    let body: Uint8Array;
    if (ForkSeq[fork] >= ForkSeq.gloas) {
      body = ForkchoiceUpdateGloas.serialize({
        forkchoiceState,
        payloadAttributes: payloadAttributes ? [toPayloadAttributesGloas(fork, payloadAttributes)] : [],
        custodyColumns: custodyColumns !== undefined ? [custodyColumns] : [],
      });
    } else if (ForkSeq[fork] >= ForkSeq.deneb) {
      body = ForkchoiceUpdateDeneb.serialize({
        forkchoiceState,
        payloadAttributes: payloadAttributes ? [toPayloadAttributesDeneb(fork, payloadAttributes)] : [],
      });
    } else if (ForkSeq[fork] >= ForkSeq.capella) {
      body = ForkchoiceUpdateCapella.serialize({
        forkchoiceState,
        payloadAttributes: payloadAttributes ? [toPayloadAttributesCapella(fork, payloadAttributes)] : [],
      });
    } else {
      body = ForkchoiceUpdateBellatrix.serialize({
        forkchoiceState,
        payloadAttributes: payloadAttributes ? [toPayloadAttributesBellatrix(payloadAttributes)] : [],
      });
    }

    // If we are just fcUing and not asking execution for payload, retry is not required
    // and we can move on, as the next fcU will be issued soon on the new slot
    const fcUReqOpts = payloadAttributes !== undefined ? forkchoiceUpdatedOpts : {...forkchoiceUpdatedOpts, retries: 0};

    const res = await this.client.request(
      {method: "POST", path: "/forkchoice", executionFork: toExecutionForkName(fork), body, responseType: "ssz"},
      {...fcUReqOpts, signal}
    );
    const {payloadStatus, payloadId} = deserializeResponse(
      ForkchoiceUpdateResponse,
      res.body,
      "forkchoiceUpdated",
      this.metrics
    );
    return {
      payloadStatus: toPayloadStatusResult(payloadStatus),
      payloadId: payloadId.length > 0 ? toHex(payloadId[0]) : null,
    };
  }

  async getPayload(fork: ForkName, payloadId: PayloadId, signal?: AbortSignal): Promise<GetPayloadResult> {
    if (!PAYLOAD_ID_REGEX.test(payloadId)) {
      throw Error(`Invalid payloadId=${payloadId}, expected 0x prefixed 8 bytes hex`);
    }

    const res = await this.client.request(
      {method: "GET", path: `/payloads/${payloadId}`, executionFork: toExecutionForkName(fork), responseType: "ssz"},
      {...getPayloadOpts, signal}
    );

    if (ForkSeq[fork] >= ForkSeq.gloas) {
      const {payload, blockValue, blobsBundle, executionRequests, shouldOverrideBuilder} = deserializeResponse(
        BuiltPayloadGloas,
        res.body,
        "getPayload",
        this.metrics
      );
      return {
        executionPayload: payload,
        executionPayloadValue: blockValue,
        blobsBundle,
        executionRequests: deserializeExecutionRequestsFromBytes(fork, executionRequests),
        shouldOverrideBuilder,
      };
    }
    if (ForkSeq[fork] >= ForkSeq.fulu) {
      const {payload, blockValue, blobsBundle, executionRequests, shouldOverrideBuilder} = deserializeResponse(
        BuiltPayloadFulu,
        res.body,
        "getPayload",
        this.metrics
      );
      return {
        executionPayload: payload,
        executionPayloadValue: blockValue,
        blobsBundle,
        executionRequests: deserializeExecutionRequestsFromBytes(fork, executionRequests),
        shouldOverrideBuilder,
      };
    }
    if (ForkSeq[fork] >= ForkSeq.electra) {
      const {payload, blockValue, blobsBundle, executionRequests, shouldOverrideBuilder} = deserializeResponse(
        BuiltPayloadElectra,
        res.body,
        "getPayload",
        this.metrics
      );
      return {
        executionPayload: payload,
        executionPayloadValue: blockValue,
        blobsBundle,
        executionRequests: deserializeExecutionRequestsFromBytes(fork, executionRequests),
        shouldOverrideBuilder,
      };
    }
    if (ForkSeq[fork] >= ForkSeq.deneb) {
      const {payload, blockValue, blobsBundle, shouldOverrideBuilder} = deserializeResponse(
        BuiltPayloadDeneb,
        res.body,
        "getPayload",
        this.metrics
      );
      return {executionPayload: payload, executionPayloadValue: blockValue, blobsBundle, shouldOverrideBuilder};
    }
    if (ForkSeq[fork] >= ForkSeq.capella) {
      const {payload, blockValue} = deserializeResponse(BuiltPayloadCapella, res.body, "getPayload", this.metrics);
      return {executionPayload: payload, executionPayloadValue: blockValue, shouldOverrideBuilder: false};
    }
    const {payload, blockValue} = deserializeResponse(BuiltPayloadBellatrix, res.body, "getPayload", this.metrics);
    return {executionPayload: payload, executionPayloadValue: blockValue, shouldOverrideBuilder: false};
  }

  async getPayloadBodiesByHashV2(blockHashes: RootHex[]): Promise<(ExecutionPayloadBodyV2 | null)[]> {
    assertReqSizeLimit(blockHashes.length, this.limits.bodiesMaxCount);
    const body = BodiesByHashRequest.serialize({blockHashes: blockHashes.map((hash) => fromHex(hash))});
    const res = await this.client.request(
      {
        method: "POST",
        path: "/bodies/hash",
        executionFork: toExecutionForkName(ForkName.gloas),
        body,
        responseType: "ssz",
      },
      getPayloadBodiesByHashOpts
    );
    const bodies = deserializeBodiesResponse(ForkName.gloas, res.body, this.metrics);
    if (bodies.length !== blockHashes.length) {
      throw Error(`Invalid bodies response length=${bodies.length} blockHashes=${blockHashes.length}`);
    }
    return bodies;
  }

  /**
   * Blobs and proofs are views into the response body rather than copies, the response is all-or-nothing
   * so every byte of it is needed. The pooled buffers of the JSON-RPC transport are not used.
   */
  async getBlobsV2(versionedHashes: VersionedHashes, _buffers?: Uint8Array[]): Promise<BlobAndProofV2[] | null> {
    assertReqSizeLimit(versionedHashes.length, this.limits.blobsMaxVersionedHashes);

    const res = await this.client.request(
      {method: "POST", path: "/blobs/v2", body: BlobsRequest.serialize({versionedHashes}), responseType: "ssz"},
      getBlobsV2Opts
    );
    // blobs/v2 is all-or-nothing, 204 means at least one blob is missing or the EL cannot serve blobs
    if (res.status === 204) {
      return null;
    }

    const {entries} = deserializeResponse(BlobsV2Response, res.body, "getBlobsV2", this.metrics, {reuseBytes: true});
    if (entries.length !== versionedHashes.length) {
      throw Error(`Invalid blobs/v2 response length=${entries.length} versionedHashes=${versionedHashes.length}`);
    }
    if (entries.some((entry) => !entry.available)) {
      return null;
    }

    return entries.map(({contents}) => {
      if (contents.proofs.length !== CELLS_PER_EXT_BLOB) {
        throw Error(`Invalid proofs length ${contents.proofs.length}, expected ${CELLS_PER_EXT_BLOB}`);
      }
      return contents;
    });
  }

  /** Cells are views into the response body, only the requested ones are kept */
  async getBlobsV4(
    versionedHashes: VersionedHashes,
    columns: ColumnIndex[]
  ): Promise<(BlobCellsAndProofs | null)[] | null> {
    assertReqSizeLimit(versionedHashes.length, this.limits.blobsMaxVersionedHashes);

    const res = await this.client.request(
      {
        method: "POST",
        path: "/blobs/v4",
        body: BlobsV4Request.serialize({versionedHashes, indicesBitarray: columnsToBitArray(columns)}),
        responseType: "ssz",
      },
      getBlobsV4Opts
    );
    if (res.status === 204) {
      return null;
    }

    const {entries} = deserializeResponse(BlobsV4Response, res.body, "getBlobsV4", this.metrics, {reuseBytes: true});
    if (entries.length !== versionedHashes.length) {
      throw Error(`Invalid blobs/v4 response length=${entries.length} versionedHashes=${versionedHashes.length}`);
    }

    return entries.map(({available, contents}) => {
      if (!available) {
        return null;
      }
      if (contents.blobCells.length !== CELLS_PER_EXT_BLOB || contents.proofs.length !== CELLS_PER_EXT_BLOB) {
        throw Error(
          `Invalid blobs/v4 entry cells=${contents.blobCells.length} proofs=${contents.proofs.length}, expected ${CELLS_PER_EXT_BLOB}`
        );
      }
      const cells = columns.map((column) => contents.blobCells[column][0] ?? null);
      const proofs = columns.map((column) => contents.proofs[column][0] ?? null);
      for (let i = 0; i < columns.length; i++) {
        if ((cells[i] === null) !== (proofs[i] === null)) {
          throw Error(`Invalid blobs/v4 entry, cell ${columns[i]} without its proof`);
        }
      }
      return {cells, proofs};
    });
  }

  exchangeCapabilities(): Promise<string[]> {
    throw Error("engine_exchangeCapabilities is not available over the REST engine API");
  }

  async getClientVersion(_clientVersion: ClientVersion): Promise<ClientVersion[]> {
    const {body} = await this.client.request(
      {method: "GET", path: "/identity", responseType: "json"},
      getClientVersionOpts
    );
    const versions = parseJson(body, "getClientVersion", this.metrics);
    if (!Array.isArray(versions)) {
      throw new EngineRestResponseError("getClientVersion", "Expected an array of client versions");
    }
    return versions.map((cv: unknown, i) => {
      if (
        !isRecord(cv) ||
        typeof cv.code !== "string" ||
        typeof cv.name !== "string" ||
        typeof cv.version !== "string" ||
        typeof cv.commit !== "string"
      ) {
        throw new EngineRestResponseError("getClientVersion", `Invalid client version at index ${i}`);
      }
      const code = Object.hasOwn(ClientCode, cv.code) ? ClientCode[cv.code as keyof typeof ClientCode] : ClientCode.XX;
      return {
        code,
        name: cv.name,
        version: cv.version,
        commit: strip0xPrefix(cv.commit),
      };
    });
  }

  getInclusionList(): Promise<bellatrix.Transactions> {
    throw Error("engine_getInclusionListV1 is not available over the REST engine API");
  }
}

function toPayloadAttributesBellatrix(attributes: PayloadAttributes) {
  return {
    timestamp: attributes.timestamp,
    prevRandao: attributes.prevRandao,
    suggestedFeeRecipient: fromHex(attributes.suggestedFeeRecipient),
  };
}

function toPayloadAttributesCapella(fork: ForkName, attributes: PayloadAttributes) {
  if (attributes.withdrawals === undefined) {
    throw Error(`withdrawals required in payload attributes for fork=${fork}`);
  }
  return {...toPayloadAttributesBellatrix(attributes), withdrawals: attributes.withdrawals};
}

function toPayloadAttributesDeneb(fork: ForkName, attributes: PayloadAttributes) {
  if (attributes.parentBeaconBlockRoot === undefined) {
    throw Error(`parentBeaconBlockRoot required in payload attributes for fork=${fork}`);
  }
  return {...toPayloadAttributesCapella(fork, attributes), parentBeaconBlockRoot: attributes.parentBeaconBlockRoot};
}

function toPayloadAttributesGloas(fork: ForkName, attributes: PayloadAttributes) {
  if (attributes.slotNumber === undefined) {
    throw Error(`slotNumber required in payload attributes for fork=${fork}`);
  }
  if (attributes.targetGasLimit === undefined) {
    throw Error(`targetGasLimit required in payload attributes for fork=${fork}`);
  }
  return {
    ...toPayloadAttributesDeneb(fork, attributes),
    slotNumber: attributes.slotNumber,
    targetGasLimit: attributes.targetGasLimit,
  };
}

function toPayloadStatusResult(payloadStatus: PayloadStatusSsz): PayloadStatusResult {
  const latestValidHash = payloadStatus.latestValidHash.length > 0 ? toRootHex(payloadStatus.latestValidHash[0]) : null;
  const validationError =
    payloadStatus.validationError.length > 0 ? textDecoder.decode(payloadStatus.validationError[0]) : null;

  switch (payloadStatus.status) {
    case PayloadStatusCode.VALID:
      return {status: ExecutionPayloadStatus.VALID, latestValidHash, validationError};
    case PayloadStatusCode.INVALID:
      return {status: ExecutionPayloadStatus.INVALID, latestValidHash, validationError};
    case PayloadStatusCode.SYNCING:
      return {status: ExecutionPayloadStatus.SYNCING, latestValidHash, validationError};
    case PayloadStatusCode.ACCEPTED:
      return {status: ExecutionPayloadStatus.ACCEPTED, latestValidHash, validationError};
    default:
      return {
        status: ExecutionPayloadStatus.ELERROR,
        latestValidHash: null,
        validationError: `Unknown payload status code ${payloadStatus.status}`,
      };
  }
}

function deserializeBodiesResponse(
  fork: ForkName,
  data: Uint8Array,
  metrics?: EngineTransportMetrics | null
): (ExecutionPayloadBodyV2 | null)[] {
  if (ForkSeq[fork] >= ForkSeq.gloas) {
    return deserializeResponse(BodiesResponseGloas, data, "getPayloadBodiesByHash", metrics).entries.map((entry) =>
      entry.available ? entry.body : null
    );
  }
  if (ForkSeq[fork] >= ForkSeq.capella) {
    return deserializeResponse(BodiesResponseCapella, data, "getPayloadBodiesByHash", metrics).entries.map((entry) =>
      entry.available ? {...entry.body, blockAccessList: null} : null
    );
  }
  return deserializeResponse(BodiesResponseBellatrix, data, "getPayloadBodiesByHash", metrics).entries.map((entry) =>
    entry.available ? {transactions: entry.body.transactions, withdrawals: null, blockAccessList: null} : null
  );
}

/** A 2xx response that does not decode is an execution client error, not an unreachable client */
function deserializeResponse<T>(
  type: Type<T>,
  body: Uint8Array,
  routeId: string,
  metrics?: EngineTransportMetrics | null,
  opts?: {reuseBytes?: boolean}
): T {
  const timer = metrics?.responseParseTime.startTimer({routeId, encoding: "ssz"});
  try {
    return type.deserialize(body, opts);
  } catch (e) {
    throw new EngineRestResponseError(routeId, `Invalid SSZ: ${(e as Error).message}`);
  } finally {
    timer?.();
  }
}

function parseJson(body: Uint8Array, routeId: string, metrics?: EngineTransportMetrics | null): unknown {
  let timer: EndTimer | undefined;
  try {
    const text = textDecoder.decode(body);
    timer = metrics?.responseParseTime.startTimer({routeId, encoding: "json"});
    return JSON.parse(text);
  } catch (e) {
    throw new EngineRestResponseError(routeId, `Invalid JSON: ${(e as Error).message}`);
  } finally {
    timer?.();
  }
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
