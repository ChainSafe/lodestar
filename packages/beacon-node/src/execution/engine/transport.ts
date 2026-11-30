import {ForkName} from "@lodestar/params";
import {BlobsBundle, ExecutionPayload, ExecutionRequests, Root, RootHex, Wei, bellatrix, gloas} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {
  ClientVersion,
  ForkchoiceUpdatedResult,
  PayloadAttributes,
  PayloadId,
  PayloadStatusResult,
  VersionedHashes,
} from "./interface.js";
import {JsonRpcHttpClientEventEmitter} from "./jsonRpcHttpClient.js";
import {ExecutionPayloadBodyV2} from "./types.js";

export type GetPayloadResult = {
  executionPayload: ExecutionPayload;
  executionPayloadValue: Wei;
  blobsBundle?: BlobsBundle;
  executionRequests?: ExecutionRequests;
  omissionClaims?: gloas.OmissionClaim[];
  shouldOverrideBuilder?: boolean;
};

/**
 * Wire-level access to the engine API of the execution client. Implementations only translate
 * between Lodestar types and the encoding of their transport, `ExecutionEngineHttp` owns request
 * ordering, engine state and result interpretation.
 */
export interface IEngineTransport {
  readonly emitter: JsonRpcHttpClientEventEmitter;

  newPayload(
    fork: ForkName,
    executionPayload: ExecutionPayload,
    versionedHashes?: VersionedHashes,
    parentBeaconBlockRoot?: Root,
    executionRequests?: ExecutionRequests,
    inclusionListsByPosition?: Uint8Array[][],
    omissionClaims?: gloas.OmissionClaim[]
  ): Promise<PayloadStatusResult>;

  forkchoiceUpdated(
    fork: ForkName,
    headBlockHash: RootHex,
    safeBlockHash: RootHex,
    finalizedBlockHash: RootHex,
    payloadAttributes?: PayloadAttributes,
    signal?: AbortSignal
  ): Promise<ForkchoiceUpdatedResult>;

  getPayload(fork: ForkName, payloadId: PayloadId, signal?: AbortSignal): Promise<GetPayloadResult>;

  getPayloadBodiesByHashV2(blockHashes: RootHex[]): Promise<(ExecutionPayloadBodyV2 | null)[]>;

  getBlobsV2(versionedHashes: VersionedHashes, buffers?: Uint8Array[]): Promise<BlobAndProofV2[] | null>;

  getClientVersion(clientVersion: ClientVersion): Promise<ClientVersion[]>;

  getInclusionList(): Promise<bellatrix.Transactions>;
}
