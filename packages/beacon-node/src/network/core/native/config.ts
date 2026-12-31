import {PrivateKey} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {ENR} from "@chainsafe/enr";
import {BeaconConfig} from "@lodestar/config";
import bindings from "@lodestar/native";
import {
  AdvertisedEndpoints,
  IpEndpoint,
  NativeApplicationConfig,
  NativeDiscoveryConfig,
  NativeGossipScoreParams,
  NativeTopicKind,
  NativeTopicScoreParams,
  NetworkStatusUpdate,
} from "@lodestar/native/network";
import {ATTESTATION_SUBNET_COUNT} from "@lodestar/params";
import {computeEpochAtSlot, getCurrentSlot} from "@lodestar/state-transition";
import {Status} from "@lodestar/types";
import {CustodyConfig} from "../../../util/dataColumns.js";
import {computeGossipPeerScoreParams} from "../../gossip/scoringParameters.js";
import {parseGossipTopic} from "../../gossip/topic.js";
import {NetworkConfig} from "../../networkConfig.js";
import {NetworkOptions} from "../../options.js";
import {computeNodeId} from "../../subnets/interface.js";
import {NativePeerAddress, parseNativeEndpoint, parseNativePeerAddress} from "./addresses.js";
import {NativeNetworkError, NativeNetworkErrorCode, nativeInteger} from "./errors.js";
import {validateNativeOptions} from "./options.js";

export const UINT64_MAX = 18446744073709551615n;
export const kinds: readonly NativeTopicKind[] = [
  "beacon_block",
  "beacon_aggregate_and_proof",
  "beacon_attestation",
  "proposer_slashing",
  "attester_slashing",
  "voluntary_exit",
  "sync_committee_contribution_and_proof",
  "sync_committee",
  "light_client_finality_update",
  "light_client_optimistic_update",
  "bls_to_execution_change",
  "data_column_sidecar",
  "execution_payload",
  "payload_attestation_message",
  "execution_payload_bid",
  "proposer_preferences",
];

export function nativeStatus(status: Status): NetworkStatusUpdate {
  const root = (value: Uint8Array): Uint8Array => {
    if (!(value instanceof Uint8Array) || value.length !== 32)
      throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "status root length"});
    return Uint8Array.from(value);
  };
  return {
    finalizedRoot: root(status.finalizedRoot),
    headRoot: root(status.headRoot),
    finalizedEpoch: BigInt(nativeInteger(status.finalizedEpoch, "finalized epoch")),
    headSlot: BigInt(nativeInteger(status.headSlot, "head slot")),
    earliestAvailableSlot:
      "earliestAvailableSlot" in status
        ? BigInt(nativeInteger(status.earliestAvailableSlot, "earliest available slot"))
        : null,
  };
}

function discovery(opts: NetworkOptions, key: PrivateKey): NativeDiscoveryConfig | null {
  if (!opts.discv5) return null;
  const {bindAddrs, bootEnrs, config} = opts.discv5;
  if (config && Object.keys(config).length > 0) {
    throw new NativeNetworkError({
      code: NativeNetworkErrorCode.CONFIGURATION,
      resource: "native discovery requires default discovery settings",
    });
  }
  nativeInteger(bootEnrs.length, "bootstrap ENRs", 64);
  if (opts.discv5.enr.length > 404)
    throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "ENR length"});
  const enr = ENR.decodeTxt(opts.discv5.enr);
  if (
    enr.publicKey.length !== key.publicKey.raw.length ||
    !enr.publicKey.every((byte, index) => byte === key.publicKey.raw[index]) ||
    enr.seq < 0n ||
    enr.seq >= UINT64_MAX
  ) {
    throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "ENR identity or sequence"});
  }
  if (enr.tcp !== undefined || enr.tcp6 !== undefined) {
    throw new NativeNetworkError({
      code: NativeNetworkErrorCode.CONFIGURATION,
      resource: "native advertisement requires TCP disabled",
    });
  }
  const bind = nativeListeners(
    [bindAddrs.ip4, bindAddrs.ip6].filter((address) => address !== undefined),
    false
  );
  for (const [family, address] of [
    [4, bindAddrs.ip4],
    [6, bindAddrs.ip6],
  ] as const) {
    if (address && parseNativeEndpoint(address, false).family !== family) {
      throw new NativeNetworkError({
        code: NativeNetworkErrorCode.CONFIGURATION,
        resource: "discovery bind address family",
      });
    }
  }
  const fixed: AdvertisedEndpoints = {};
  const explicit = opts.native?.discovery?.fixed;
  for (const [family, ipKey, udpKey, quicKey] of [
    [4, "ip4", "udp", "quic"],
    [6, "ip6", "udp6", "quic6"],
  ] as const) {
    const ip = explicit?.[ipKey];
    if (ip !== undefined) fixed[ipKey] = parseNativeEndpoint(`/ip${family}/${ip}/udp/1`, false).address;
    for (const portKey of [udpKey, quicKey]) {
      const port = explicit?.[portKey];
      if (port !== undefined) fixed[portKey] = nativeInteger(port, "advertised port", 65535, 1);
    }
  }
  const initialText = opts.native?.discovery?.initialEnr;
  if (initialText !== undefined && initialText.length > 404)
    throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "initial ENR length"});
  const initial = initialText === undefined ? enr : ENR.decodeTxt(initialText);
  if (!initial.publicKey.every((byte, index) => byte === key.publicKey.raw[index]))
    throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "initial ENR identity"});
  const advertisement: AdvertisedEndpoints = {};
  for (const [family, ipKey, udpKey] of [
    [4, "ip4", "udp"],
    [6, "ip6", "udp6"],
  ] as const) {
    if (!bind.some((endpoint) => endpoint.family === family)) continue;
    const udp = initial.getLocationMultiaddr(family === 4 ? "udp4" : "udp6");
    if (!udp) continue;
    const endpoint = parseNativeEndpoint(udp.toString(), false);
    advertisement[ipKey] = endpoint.address;
    if (endpoint.port > 0) advertisement[udpKey] = endpoint.port;
  }
  return {
    bind,
    sequenceNumber: enr.seq + 1n,
    bootstrapEnrs: bootEnrs.map((text) => {
      if (text.length > 404)
        throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "bootstrap ENR length"});
      return ENR.decodeTxt(text).encode();
    }),
    advertisement,
    fixed,
  };
}

function nativeListeners(addresses: readonly string[], quic: boolean): IpEndpoint[] {
  if (addresses.length < 1 || addresses.length > 2) {
    throw new NativeNetworkError({
      code: NativeNetworkErrorCode.CONFIGURATION,
      resource: "native networking requires one listener per IP family",
    });
  }
  const endpoints = addresses.map((address) => parseNativeEndpoint(address, quic));
  if (endpoints.length === 2 && endpoints[0].family === endpoints[1].family) {
    throw new NativeNetworkError({
      code: NativeNetworkErrorCode.CONFIGURATION,
      resource: "duplicate listener address family",
    });
  }
  return endpoints;
}

function validateChainConfig(config: BeaconConfig): void {
  nativeInteger(config.SUBNETS_PER_NODE, "long lived subnets", ATTESTATION_SUBNET_COUNT, 1);
  nativeInteger(config.EPOCHS_PER_SUBNET_SUBSCRIPTION, "subnet subscription epochs", Number.MAX_SAFE_INTEGER, 1);
  nativeInteger(config.DATA_COLUMN_SIDECAR_SUBNET_COUNT, "column subnets", 128, 1);
  nativeInteger(config.forkBoundariesAscendingEpochOrder.length, "fork boundaries", 64, 1);
}

function gossipScore(
  networkConfig: NetworkConfig,
  genesisTime: number,
  activeValidatorCount: number
): NativeGossipScoreParams {
  const {config} = networkConfig;
  const currentSlot = getCurrentSlot(config, genesisTime);
  const {
    IPColocationFactorWeight = 0,
    behaviourPenaltyWeight = 0,
    behaviourPenaltyDecay = 0,
    topicScoreCap = 0,
    topics: byTopic = {},
  } = computeGossipPeerScoreParams({
    networkConfig,
    eth2Context: {activeValidatorCount, currentSlot, currentEpoch: computeEpochAtSlot(currentSlot)},
  });
  const topics: Partial<Record<NativeTopicKind, NativeTopicScoreParams>> = {};
  for (const [topic, params] of Object.entries(byTopic)) topics[`${parseGossipTopic(config, topic).type}`] = params;
  return {IPColocationFactorWeight, behaviourPenaltyWeight, behaviourPenaltyDecay, topicScoreCap, topics};
}

export function createNativeConfig(
  opts: NetworkOptions,
  config: BeaconConfig,
  key: PrivateKey,
  genesisTime: number,
  status: Status,
  custodyGroupCount: number,
  activeValidatorCount: number
): {
  /** The network selects the log level from its logger at initialization. */
  application: Omit<NativeApplicationConfig, "logLevel">;
  directPeers: NativePeerAddress[];
  bootPeers: NativePeerAddress[];
} {
  validateNativeOptions(opts);
  validateChainConfig(config);
  const directPeers = (opts.directPeers ?? []).map(parseNativePeerAddress);
  const bootPeers = (opts.bootMultiaddrs ?? []).map((address) => {
    if (typeof address !== "string" || address.length > 256 || !address.startsWith("/"))
      throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "bootstrap address"});
    return parseNativePeerAddress(address);
  });
  if (key.type !== "secp256k1")
    throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "secp256k1 identity required"});
  nativeInteger(activeValidatorCount, "active validators", Number.MAX_SAFE_INTEGER, 1);
  const listeners = nativeListeners(opts.localMultiaddrs, true);
  const nodeId = computeNodeId(peerIdFromPrivateKey(key));
  const networkConfig: NetworkConfig = {
    nodeId,
    config,
    custodyConfig: new CustodyConfig({nodeId, config, initialCustodyGroupCount: custodyGroupCount}),
  };
  const application: Omit<NativeApplicationConfig, "logLevel"> = {
    traceGossip: opts.native?.traceGossip,
    ...(opts.xrayAddress ? {xray: {address: opts.xrayAddress, waitForAttach: opts.xrayWaitForAttach ?? false}} : {}),
    transport: {
      initialCongestionWindowPackets: opts.native?.initialCongestionWindowPackets,
      receiveDatagramsPerTurn: opts.native?.receiveDatagramsPerTurn,
    },
    beaconConfig: new bindings.BeaconConfig(config, config.genesisValidatorsRoot),
    activeValidatorCount,
    bind: listeners,
    discovery: discovery(opts, key),
    genesisTime: BigInt(nativeInteger(genesisTime, "genesis time")),
    subscriptions: {
      subscribeAllSubnets: opts.subscribeAllSubnets ?? false,
      slotsToSubscribeBeforeAggregatorDuty: opts.slotsToSubscribeBeforeAggregatorDuty,
      targetGroupPeers: opts.targetGroupPeers,
    },
    local: {
      status: nativeStatus(status),
      metadata: {
        sequenceNumber: 0n,
        attnets: new Uint8Array(8),
        syncnets: 0,
        custodyGroupCount: BigInt(
          nativeInteger(custodyGroupCount, "custody groups", config.NUMBER_OF_CUSTODY_GROUPS, 1)
        ),
      },
    },
    serveLightClients: !(opts.disableLightClientServer ?? false),
    identify: {agentVersion: opts.private ? "" : `Lodestar/${opts.version ?? "dev"}`, protocolVersion: "eth2/1.0.0"},
    resources: {
      targetPeers: opts.targetPeers,
      maxPeers: opts.maxPeers,
      receiveBudgetBytes: opts.native?.receiveBudgetBytes,
    },
    gossipPolicy: {
      topicConcurrency: opts.maxGossipTopicConcurrency,
      score: gossipScore(networkConfig, genesisTime, activeValidatorCount),
    },
    identitySecretKey: Uint8Array.from(key.raw),
  };
  return {application, directPeers, bootPeers};
}
