import {BeaconConfig} from "@lodestar/config";
import {ForkName, isForkPostGloas} from "@lodestar/params";
import {ContextBytesFactory, ContextBytesType, Encoding, TypeSizes} from "@lodestar/reqresp";
import {computeMaxGloasDataColumnSidecarSize} from "../../util/sszBytes.js";
import {rateLimitQuotas} from "./rateLimit.js";
import {ProtocolNoHandler, ReqRespMethod, Version, requestSszTypeByMethod, responseSszTypeByMethod} from "./types.js";

export const Goodbye = toProtocol({
  method: ReqRespMethod.Goodbye,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
});

export const Metadata = toProtocol({
  method: ReqRespMethod.Metadata,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
});

export const MetadataV2 = toProtocol({
  method: ReqRespMethod.Metadata,
  version: Version.V2,
  contextBytesType: ContextBytesType.Empty,
});

export const MetadataV3 = toProtocol({
  method: ReqRespMethod.Metadata,
  version: Version.V3,
  contextBytesType: ContextBytesType.Empty,
});

export const MetadataV4 = toProtocol({
  method: ReqRespMethod.Metadata,
  version: Version.V4,
  contextBytesType: ContextBytesType.Empty,
});

export const Ping = toProtocol({
  method: ReqRespMethod.Ping,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
});

export const Status = toProtocol({
  method: ReqRespMethod.Status,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
});

export const StatusV2 = toProtocol({
  method: ReqRespMethod.Status,
  version: Version.V2,
  contextBytesType: ContextBytesType.Empty,
});

// A by-range response is a whole batch, an epoch of ~0.5 MB PQ blocks is ~16 MB, which honest peers
// on busy uplinks often cannot send within the default 10s RESP_TIMEOUT
const BY_RANGE_RESP_TIMEOUT = 60 * 1000;

export const BeaconBlocksByRange = toProtocol({
  method: ReqRespMethod.BeaconBlocksByRange,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
  respTimeoutMs: BY_RANGE_RESP_TIMEOUT,
});

export const BeaconBlocksByRangeV2 = toProtocol({
  method: ReqRespMethod.BeaconBlocksByRange,
  version: Version.V2,
  contextBytesType: ContextBytesType.ForkDigest,
  respTimeoutMs: BY_RANGE_RESP_TIMEOUT,
});

export const BeaconBlocksByRoot = toProtocol({
  method: ReqRespMethod.BeaconBlocksByRoot,
  version: Version.V1,
  contextBytesType: ContextBytesType.Empty,
});

export const BeaconBlocksByRootV2 = toProtocol({
  method: ReqRespMethod.BeaconBlocksByRoot,
  version: Version.V2,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const BeaconBlocksByHead = toProtocol({
  method: ReqRespMethod.BeaconBlocksByHead,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const DataColumnSidecarsByRange = toProtocol({
  method: ReqRespMethod.DataColumnSidecarsByRange,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
  respTimeoutMs: BY_RANGE_RESP_TIMEOUT,
});

export const DataColumnSidecarsByRoot = toProtocol({
  method: ReqRespMethod.DataColumnSidecarsByRoot,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const ExecutionPayloadEnvelopesByRoot = toProtocol({
  method: ReqRespMethod.ExecutionPayloadEnvelopesByRoot,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const ExecutionPayloadEnvelopesByRange = toProtocol({
  method: ReqRespMethod.ExecutionPayloadEnvelopesByRange,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
  respTimeoutMs: BY_RANGE_RESP_TIMEOUT,
});

export const LightClientBootstrap = toProtocol({
  method: ReqRespMethod.LightClientBootstrap,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const LightClientFinalityUpdate = toProtocol({
  method: ReqRespMethod.LightClientFinalityUpdate,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const LightClientOptimisticUpdate = toProtocol({
  method: ReqRespMethod.LightClientOptimisticUpdate,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

export const LightClientUpdatesByRange = toProtocol({
  method: ReqRespMethod.LightClientUpdatesByRange,
  version: Version.V1,
  contextBytesType: ContextBytesType.ForkDigest,
});

type ProtocolSummary = {
  method: ReqRespMethod;
  version: Version;
  contextBytesType: ContextBytesType;
  respTimeoutMs?: number;
};

function toProtocol(protocol: ProtocolSummary) {
  return (fork: ForkName, config: BeaconConfig): ProtocolNoHandler => {
    const requestType = requestSszTypeByMethod(fork, config)[protocol.method];
    return {
      method: protocol.method,
      version: protocol.version,
      encoding: Encoding.SSZ_SNAPPY,
      contextBytes: toContextBytes(protocol.contextBytesType, config),
      respTimeoutMs: protocol.respTimeoutMs,
      inboundRateLimits: rateLimitQuotas(fork, config)[protocol.method],
      requestSizes: requestType === null ? null : clampTypeSizes(requestType, config.MAX_PAYLOAD_SIZE),
      responseSizes: (fork) =>
        clampResponseTypeSizes(
          responseSszTypeByMethod[protocol.method](fork, protocol.version),
          protocol.method,
          fork,
          config
        ),
    };
  };
}

function clampResponseTypeSizes(
  type: TypeSizes,
  method: ReqRespMethod,
  fork: ForkName,
  config: BeaconConfig
): TypeSizes {
  let maxPayloadSize = config.MAX_PAYLOAD_SIZE;
  if (isForkPostGloas(fork)) {
    switch (method) {
      case ReqRespMethod.DataColumnSidecarsByRange:
      case ReqRespMethod.DataColumnSidecarsByRoot:
        maxPayloadSize = Math.min(maxPayloadSize, computeMaxGloasDataColumnSidecarSize(config));
        break;
    }
  }
  return clampTypeSizes(type, maxPayloadSize);
}

/**
 * Length-prefix must be within the SSZ type bounds or the configured payload limit, whichever is smaller.
 * https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.12/specs/phase0/p2p-interface.md#encoding-strategies
 */
function clampTypeSizes(type: TypeSizes, maxPayloadSize: number): TypeSizes {
  return {minSize: type.minSize, maxSize: Math.min(type.maxSize, maxPayloadSize)};
}

function toContextBytes(type: ContextBytesType, config: BeaconConfig): ContextBytesFactory {
  switch (type) {
    case ContextBytesType.Empty:
      return {type: ContextBytesType.Empty};
    case ContextBytesType.ForkDigest:
      return {type: ContextBytesType.ForkDigest, config};
  }
}
