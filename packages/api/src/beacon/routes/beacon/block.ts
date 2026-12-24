import {ContainerType, Type, ValueOf} from "@chainsafe/ssz";
import {ChainForkConfig} from "@lodestar/config";
import {
  ForkAll,
  ForkPostDeneb,
  ForkPostGloas,
  ForkPreBellatrix,
  ForkPreDeneb,
  ForkPreGloas,
  isForkPostBellatrix,
  isForkPostDeneb,
  isForkPostGloas,
  isForkPostIzar,
} from "@lodestar/params";
import {
  Attestation,
  RootHex,
  SignedBeaconBlock,
  SignedBlindedBeaconBlock,
  SignedBlockContents,
  SignedExecutionPayloadEnvelope,
  SignedExecutionPayloadEnvelopeContents,
  Slot,
  deneb,
  gloas,
  isSignedExecutionPayloadEnvelopeContents,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {bytesToInt} from "@lodestar/utils";
import {EmptyMeta, EmptyResponseCodec, EmptyResponseData, WithVersion} from "../../../utils/codecs.js";
import {getPostBellatrixForkTypes, getPostGloasForkTypes, toForkName} from "../../../utils/fork.js";
import {fromHeaders} from "../../../utils/headers.js";
import {Endpoint, RequestCodec, ResponseDataCodec, RouteDefinitions, Schema} from "../../../utils/index.js";
import {
  ExecutionOptimisticAndFinalizedCodec,
  ExecutionOptimisticAndFinalizedMeta,
  ExecutionOptimisticFinalizedAndVersionCodec,
  ExecutionOptimisticFinalizedAndVersionMeta,
  MetaHeader,
} from "../../../utils/metadata.js";
import {toBoolean} from "../../../utils/serdes.js";
import {WireFormat} from "../../../utils/wireFormat.js";

export const BlockHeaderResponseType = new ContainerType({
  root: ssz.Root,
  canonical: ssz.Boolean,
  header: ssz.phase0.SignedBeaconBlockHeader,
});
const BlockHeaderResponseTypeIzar = new ContainerType({
  root: ssz.Root,
  canonical: ssz.Boolean,
  header: ssz.izar.SignedBeaconBlockHeader,
});
export const RootResponseType = new ContainerType({
  root: ssz.Root,
});

export type BlockHeaderResponse = ValueOf<typeof BlockHeaderResponseType>;
export type RootResponse = ValueOf<typeof RootResponseType>;

export type BlockId = RootHex | Slot | "head" | "genesis" | "finalized" | "justified";

export type BlockArgs = {
  /**
   * Block identifier.
   * Can be one of: "head" (canonical head in node's view), "genesis", "finalized", "justified", \<slot\>, \<hex encoded blockRoot with 0x prefix\>.
   */
  blockId: BlockId;
};

export enum BroadcastValidation {
  gossip = "gossip",
  consensus = "consensus",
  consensusAndEquivocation = "consensus_and_equivocation",
}

export type Endpoints = {
  /**
   * Get block
   * Retrieves block details for given block id.
   */
  getBlockV2: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    SignedBeaconBlock<ForkAll>,
    ExecutionOptimisticFinalizedAndVersionMeta
  >;

  /**
   * Get blinded block
   * Retrieves blinded block for given block id.
   */
  getBlindedBlock: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    SignedBlindedBeaconBlock | SignedBeaconBlock<ForkPreBellatrix>,
    ExecutionOptimisticFinalizedAndVersionMeta
  >;

  /**
   * Get block attestations
   * Retrieves attestation included in requested block.
   */
  getBlockAttestationsV2: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    Attestation<ForkAll>[],
    ExecutionOptimisticFinalizedAndVersionMeta
  >;

  /**
   * Get block header
   * Retrieves block header for given block id.
   */
  getBlockHeader: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    BlockHeaderResponse,
    ExecutionOptimisticAndFinalizedMeta
  >;

  /**
   * Get block headers
   * Retrieves block headers matching given query. By default it will fetch current head slot blocks.
   */
  getBlockHeaders: Endpoint<
    "GET",
    {slot?: Slot; parentRoot?: string},
    {query: {slot?: number; parent_root?: string}},
    BlockHeaderResponse[],
    ExecutionOptimisticAndFinalizedMeta
  >;

  /**
   * Get block root
   * Retrieves hashTreeRoot of BeaconBlock/BeaconBlockHeader
   */
  getBlockRoot: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    RootResponse,
    ExecutionOptimisticAndFinalizedMeta
  >;

  /**
   * Publish a signed block.
   * Instructs the beacon node to broadcast a newly signed beacon block to the beacon network,
   * to be included in the beacon chain. The beacon node is not required to validate the signed
   * `BeaconBlock`, and a successful response (20X) only indicates that the broadcast has been
   * successful. The beacon node is expected to integrate the new block into its state, and
   * therefore validate the block internally, however blocks which fail the validation are still
   * broadcast but a different status code is returned (202)
   *
   * Returns if the block was validated successfully and has been broadcast. It has also been integrated into the beacon node's database.
   */
  publishBlockV2: Endpoint<
    "POST",
    {
      signedBlockContents: SignedBlockContents<ForkAll>;
      broadcastValidation?: BroadcastValidation;
      /**
       * The url of the winning builder as returned by `produceBlockV4`. The beacon node forwards
       * the signed block to this builder so it can help disseminate the block and learn that
       * its bid won without waiting for gossip.
       */
      builderUrl?: string;
    },
    {
      body: unknown;
      headers: {[MetaHeader.Version]: string; [MetaHeader.BuilderUrl]?: string};
      query: {broadcast_validation?: string};
    },
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Publish a signed blinded block by submitting it to the mev relay and patching in the block
   * transactions beacon node gets in response.
   */
  publishBlindedBlockV2: Endpoint<
    "POST",
    {
      signedBlindedBlock: SignedBlindedBeaconBlock;
      broadcastValidation?: BroadcastValidation;
    },
    {body: unknown; headers: {[MetaHeader.Version]: string}; query: {broadcast_validation?: string}},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Publish signed execution payload envelope.
   * Instructs the beacon node to broadcast a signed execution payload envelope to the network,
   * to be gossiped for payload validation. A success response (20x) indicates that the envelope
   * passed gossip validation and was successfully broadcast onto the network.
   *
   * The request body is either a `SignedExecutionPayloadEnvelopeContents` (envelope with blobs
   * and KZG proofs, stateless flow) or a `SignedExecutionPayloadEnvelope` (stateful flow,
   * the beacon node attaches blobs and KZG proofs from its block production cache).
   */
  publishExecutionPayloadEnvelope: Endpoint<
    "POST",
    {
      signedEnvelopeOrContents: SignedExecutionPayloadEnvelopeContents | SignedExecutionPayloadEnvelope;
      broadcastValidation?: BroadcastValidation;
    },
    {
      body: unknown;
      headers: {[MetaHeader.Version]: string; [MetaHeader.BlobDataIncluded]: string};
      query: {broadcast_validation?: string};
    },
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Publish signed execution payload bid.
   * Instructs the beacon node to broadcast a signed execution payload bid to the network,
   * to be gossiped for potential inclusion in block building. The beacon node SHOULD run gossip
   * validation on the bid before broadcasting it, but MAY skip validation for bids submitted by a
   * locally configured builder to reduce publishing latency. A success response (20x) indicates
   * that the bid was successfully broadcast onto the network.
   */
  publishExecutionPayloadBid: Endpoint<
    "POST",
    {signedExecutionPayloadBid: gloas.SignedExecutionPayloadBid},
    {body: unknown; headers: {[MetaHeader.Version]: string}},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Get signed execution payload envelope.
   * Retrieves signed execution payload envelope for a given block id.
   */
  getSignedExecutionPayloadEnvelope: Endpoint<
    "GET",
    BlockArgs,
    {params: {block_id: string}},
    SignedExecutionPayloadEnvelope,
    ExecutionOptimisticFinalizedAndVersionMeta
  >;

  /**
   * Get block BlobSidecar
   * Retrieves BlobSidecar included in requested block.
   */
  getBlobSidecars: Endpoint<
    "GET",
    BlockArgs & {
      /**
       * Array of indices for blob sidecars to request for in the specified block.
       * Returns all blob sidecars in the block if not specified.
       */
      indices?: number[];
    },
    {params: {block_id: string}; query: {indices?: number[]}},
    deneb.BlobSidecars,
    ExecutionOptimisticFinalizedAndVersionMeta
  >;

  /**
   * Get blobs
   * Retrieves blobs for a given block id.
   */
  getBlobs: Endpoint<
    "GET",
    BlockArgs & {
      /**
       * Array of versioned hashes for blobs to request for in the specified block.
       * Returns all blobs in the block if not specified.
       */
      versionedHashes?: string[];
    },
    {params: {block_id: string}; query: {versioned_hashes?: string[]}},
    deneb.Blobs,
    ExecutionOptimisticAndFinalizedMeta
  >;
};

// biome-ignore lint/suspicious/noExplicitAny: Return type has to match multiple routes and we only care about request type here
const blockIdOnlyReq: RequestCodec<Endpoint<"GET", {blockId: BlockId}, {params: {block_id: string}}, any, any>> = {
  writeReq: ({blockId}) => ({params: {block_id: blockId.toString()}}),
  parseReq: ({params}) => ({blockId: params.block_id}),
  schema: {params: {block_id: Schema.StringRequired}},
};

/**
 * The header of an Izar block carries an XMSS signature. The header endpoints have no version, the slot of a header tells
 * its fork.
 */
function getBlockHeaderCodecs(config: ChainForkConfig): {
  header: ResponseDataCodec<BlockHeaderResponse, ExecutionOptimisticAndFinalizedMeta>;
  headers: ResponseDataCodec<BlockHeaderResponse[], ExecutionOptimisticAndFinalizedMeta>;
} {
  const getType = (slot: Slot): typeof BlockHeaderResponseType =>
    isForkPostIzar(config.getForkName(slot)) ? BlockHeaderResponseTypeIzar : BlockHeaderResponseType;
  // The types only differ in the size of the signature, which comes last, so the slot is at the same offset in both
  const slotOffset = ssz.Root.fixedSize + ssz.Boolean.fixedSize;
  const getTypeFromBytes = (data: Uint8Array): typeof BlockHeaderResponseType =>
    getType(bytesToInt(data.subarray(slotOffset, slotOffset + 8)));

  const toJson = (data: BlockHeaderResponse): unknown => getType(data.header.message.slot).toJson(data);
  const fromJson = (data: unknown): BlockHeaderResponse =>
    getType(Number((data as {header: {message: {slot: string}}}).header.message.slot)).fromJson(data);
  const serialize = (data: BlockHeaderResponse): Uint8Array => getType(data.header.message.slot).serialize(data);

  return {
    header: {toJson, fromJson, serialize, deserialize: (data) => getTypeFromBytes(data).deserialize(data)},
    // Children of the same parent can be on both sides of the upgrade, so each header has its own type
    headers: {
      toJson: (data) => data.map(toJson),
      fromJson: (data) => (data as unknown[]).map(fromJson),
      serialize: (data) => {
        const chunks = data.map(serialize);
        const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return bytes;
      },
      deserialize: (data) => {
        const headers: BlockHeaderResponse[] = [];
        while (data.length > 0) {
          const type = getTypeFromBytes(data);
          headers.push(type.deserialize(data.subarray(0, type.minSize)));
          data = data.subarray(type.minSize);
        }
        return headers;
      },
    },
  };
}

export function getDefinitions(config: ChainForkConfig): RouteDefinitions<Endpoints> {
  const blockHeaderCodecs = getBlockHeaderCodecs(config);

  return {
    getBlockV2: {
      url: "/eth/v2/beacon/blocks/{block_id}",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: WithVersion((fork) => sszTypesFor(fork).SignedBeaconBlock),
        meta: ExecutionOptimisticFinalizedAndVersionCodec,
      },
    },
    getBlindedBlock: {
      url: "/eth/v1/beacon/blinded_blocks/{block_id}",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: WithVersion((fork) =>
          isForkPostBellatrix(fork) ? ssz[fork].SignedBlindedBeaconBlock : ssz[fork].SignedBeaconBlock
        ),
        meta: ExecutionOptimisticFinalizedAndVersionCodec,
      },
    },
    getBlockAttestationsV2: {
      url: "/eth/v2/beacon/blocks/{block_id}/attestations",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: WithVersion((fork) => ssz[fork].BeaconBlockBody.fields.attestations as Type<Attestation<ForkAll>[]>),
        meta: ExecutionOptimisticFinalizedAndVersionCodec,
      },
    },
    getBlockHeader: {
      url: "/eth/v1/beacon/headers/{block_id}",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: blockHeaderCodecs.header,
        meta: ExecutionOptimisticAndFinalizedCodec,
      },
    },
    getBlockHeaders: {
      url: "/eth/v1/beacon/headers",
      method: "GET",
      req: {
        writeReq: ({slot, parentRoot}) => ({query: {slot, parent_root: parentRoot}}),
        parseReq: ({query}) => ({slot: query.slot, parentRoot: query.parent_root}),
        schema: {query: {slot: Schema.Uint, parent_root: Schema.String}},
      },
      resp: {
        data: blockHeaderCodecs.headers,
        meta: ExecutionOptimisticAndFinalizedCodec,
      },
    },
    getBlockRoot: {
      url: "/eth/v1/beacon/blocks/{block_id}/root",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: RootResponseType,
        meta: ExecutionOptimisticAndFinalizedCodec,
      },
    },
    publishBlockV2: {
      url: "/eth/v2/beacon/blocks",
      method: "POST",
      req: {
        writeReqJson: ({signedBlockContents, broadcastValidation, builderUrl}) => {
          const slot = signedBlockContents.signedBlock.message.slot;
          const fork = config.getForkName(slot);
          return {
            body:
              isForkPostDeneb(fork) && !isForkPostGloas(fork)
                ? sszTypesFor(fork).SignedBlockContents.toJson(
                    signedBlockContents as SignedBlockContents<ForkPostDeneb & ForkPreGloas>
                  )
                : sszTypesFor(fork).SignedBeaconBlock.toJson(
                    signedBlockContents.signedBlock as SignedBeaconBlock<ForkPreDeneb | ForkPostGloas>
                  ),
            headers: {
              [MetaHeader.Version]: fork,
              ...(builderUrl !== undefined ? {[MetaHeader.BuilderUrl]: builderUrl} : {}),
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqJson: ({body, headers, query}) => {
          const forkName = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedBlockContents:
              isForkPostDeneb(forkName) && !isForkPostGloas(forkName)
                ? sszTypesFor(forkName).SignedBlockContents.fromJson(body)
                : ({signedBlock: sszTypesFor(forkName).SignedBeaconBlock.fromJson(body)} as SignedBlockContents<
                    ForkPreDeneb | ForkPostGloas
                  >),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
            builderUrl: fromHeaders(headers, MetaHeader.BuilderUrl, false),
          };
        },
        writeReqSsz: ({signedBlockContents, broadcastValidation, builderUrl}) => {
          const slot = signedBlockContents.signedBlock.message.slot;
          const fork = config.getForkName(slot);

          return {
            body:
              isForkPostDeneb(fork) && !isForkPostGloas(fork)
                ? sszTypesFor(fork).SignedBlockContents.serialize(
                    signedBlockContents as SignedBlockContents<ForkPostDeneb & ForkPreGloas>
                  )
                : sszTypesFor(fork).SignedBeaconBlock.serialize(
                    signedBlockContents.signedBlock as SignedBeaconBlock<ForkPreDeneb | ForkPostGloas>
                  ),
            headers: {
              [MetaHeader.Version]: fork,
              ...(builderUrl !== undefined ? {[MetaHeader.BuilderUrl]: builderUrl} : {}),
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqSsz: ({body, headers, query}) => {
          const forkName = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedBlockContents:
              isForkPostDeneb(forkName) && !isForkPostGloas(forkName)
                ? sszTypesFor(forkName).SignedBlockContents.deserialize(body)
                : ({signedBlock: sszTypesFor(forkName).SignedBeaconBlock.deserialize(body)} as SignedBlockContents<
                    ForkPreDeneb | ForkPostGloas
                  >),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
            builderUrl: fromHeaders(headers, MetaHeader.BuilderUrl, false),
          };
        },
        schema: {
          body: Schema.Object,
          query: {broadcast_validation: Schema.String},
          headers: {[MetaHeader.Version]: Schema.String, [MetaHeader.BuilderUrl]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
      init: {
        requestWireFormat: WireFormat.ssz,
      },
    },
    publishBlindedBlockV2: {
      url: "/eth/v2/beacon/blinded_blocks",
      method: "POST",
      req: {
        writeReqJson: ({signedBlindedBlock, broadcastValidation}) => {
          const fork = config.getForkName(signedBlindedBlock.message.slot);
          return {
            body: getPostBellatrixForkTypes(fork).SignedBlindedBeaconBlock.toJson(signedBlindedBlock),
            headers: {
              [MetaHeader.Version]: fork,
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqJson: ({body, headers, query}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedBlindedBlock: getPostBellatrixForkTypes(fork).SignedBlindedBeaconBlock.fromJson(body),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
          };
        },
        writeReqSsz: ({signedBlindedBlock, broadcastValidation}) => {
          const fork = config.getForkName(signedBlindedBlock.message.slot);
          return {
            body: getPostBellatrixForkTypes(fork).SignedBlindedBeaconBlock.serialize(signedBlindedBlock),
            headers: {
              [MetaHeader.Version]: fork,
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqSsz: ({body, headers, query}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedBlindedBlock: getPostBellatrixForkTypes(fork).SignedBlindedBeaconBlock.deserialize(body),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
          };
        },
        schema: {
          body: Schema.Object,
          query: {broadcast_validation: Schema.String},
          headers: {[MetaHeader.Version]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
      init: {
        requestWireFormat: WireFormat.ssz,
      },
    },
    publishExecutionPayloadEnvelope: {
      url: "/eth/v1/beacon/execution_payload_envelopes",
      method: "POST",
      req: {
        writeReqJson: ({signedEnvelopeOrContents, broadcastValidation}) => {
          const blobDataIncluded = isSignedExecutionPayloadEnvelopeContents(signedEnvelopeOrContents);
          const fork = config.getForkName(
            (blobDataIncluded ? signedEnvelopeOrContents.signedExecutionPayloadEnvelope : signedEnvelopeOrContents)
              .message.payload.slotNumber
          );
          return {
            body: blobDataIncluded
              ? getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelopeContents.toJson(signedEnvelopeOrContents)
              : getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelope.toJson(signedEnvelopeOrContents),
            headers: {
              [MetaHeader.Version]: fork,
              [MetaHeader.BlobDataIncluded]: blobDataIncluded.toString(),
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqJson: ({body, headers, query}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          const blobDataIncluded = toBoolean(fromHeaders(headers, MetaHeader.BlobDataIncluded));
          return {
            signedEnvelopeOrContents: blobDataIncluded
              ? getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelopeContents.fromJson(body)
              : getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelope.fromJson(body),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
          };
        },
        writeReqSsz: ({signedEnvelopeOrContents, broadcastValidation}) => {
          const blobDataIncluded = isSignedExecutionPayloadEnvelopeContents(signedEnvelopeOrContents);
          const fork = config.getForkName(
            (blobDataIncluded ? signedEnvelopeOrContents.signedExecutionPayloadEnvelope : signedEnvelopeOrContents)
              .message.payload.slotNumber
          );
          return {
            body: blobDataIncluded
              ? getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelopeContents.serialize(signedEnvelopeOrContents)
              : getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelope.serialize(signedEnvelopeOrContents),
            headers: {
              [MetaHeader.Version]: fork,
              [MetaHeader.BlobDataIncluded]: blobDataIncluded.toString(),
            },
            query: {broadcast_validation: broadcastValidation},
          };
        },
        parseReqSsz: ({body, headers, query}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          const blobDataIncluded = toBoolean(fromHeaders(headers, MetaHeader.BlobDataIncluded));
          return {
            signedEnvelopeOrContents: blobDataIncluded
              ? getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelopeContents.deserialize(body)
              : getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelope.deserialize(body),
            broadcastValidation: query.broadcast_validation as BroadcastValidation,
          };
        },
        schema: {
          body: Schema.Object,
          query: {broadcast_validation: Schema.String},
          headers: {[MetaHeader.Version]: Schema.String, [MetaHeader.BlobDataIncluded]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
      init: {
        requestWireFormat: WireFormat.ssz,
      },
    },
    publishExecutionPayloadBid: {
      url: "/eth/v1/beacon/execution_payload_bids",
      method: "POST",
      req: {
        writeReqJson: ({signedExecutionPayloadBid}) => {
          const fork = config.getForkName(signedExecutionPayloadBid.message.slot);
          return {
            body: getPostGloasForkTypes(fork).SignedExecutionPayloadBid.toJson(signedExecutionPayloadBid),
            headers: {
              [MetaHeader.Version]: fork,
            },
          };
        },
        parseReqJson: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedExecutionPayloadBid: getPostGloasForkTypes(fork).SignedExecutionPayloadBid.fromJson(body),
          };
        },
        writeReqSsz: ({signedExecutionPayloadBid}) => {
          const fork = config.getForkName(signedExecutionPayloadBid.message.slot);
          return {
            body: getPostGloasForkTypes(fork).SignedExecutionPayloadBid.serialize(signedExecutionPayloadBid),
            headers: {
              [MetaHeader.Version]: fork,
            },
          };
        },
        parseReqSsz: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedExecutionPayloadBid: getPostGloasForkTypes(fork).SignedExecutionPayloadBid.deserialize(body),
          };
        },
        schema: {
          body: Schema.Object,
          headers: {[MetaHeader.Version]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
      init: {
        requestWireFormat: WireFormat.ssz,
      },
    },
    getSignedExecutionPayloadEnvelope: {
      url: "/eth/v1/beacon/execution_payload_envelopes/{block_id}",
      method: "GET",
      req: blockIdOnlyReq,
      resp: {
        data: WithVersion((fork) => getPostGloasForkTypes(fork).SignedExecutionPayloadEnvelope),
        meta: ExecutionOptimisticFinalizedAndVersionCodec,
      },
    },
    getBlobSidecars: {
      url: "/eth/v1/beacon/blob_sidecars/{block_id}",
      method: "GET",
      req: {
        writeReq: ({blockId, indices}) => ({params: {block_id: blockId.toString()}, query: {indices}}),
        parseReq: ({params, query}) => ({blockId: params.block_id, indices: query.indices}),
        schema: {params: {block_id: Schema.StringRequired}, query: {indices: Schema.UintArray}},
      },
      resp: {
        data: ssz.deneb.BlobSidecars,
        meta: ExecutionOptimisticFinalizedAndVersionCodec,
      },
    },
    getBlobs: {
      url: "/eth/v1/beacon/blobs/{block_id}",
      method: "GET",
      req: {
        writeReq: ({blockId, versionedHashes}) => ({
          params: {block_id: blockId.toString()},
          query: {versioned_hashes: versionedHashes},
        }),
        parseReq: ({params, query}) => ({
          blockId: params.block_id,
          versionedHashes: query.versioned_hashes?.map((hash) => hash.toLowerCase()),
        }),
        schema: {params: {block_id: Schema.StringRequired}, query: {versioned_hashes: Schema.StringArray}},
      },
      resp: {
        data: ssz.deneb.Blobs,
        meta: ExecutionOptimisticAndFinalizedCodec,
      },
    },
  };
}
