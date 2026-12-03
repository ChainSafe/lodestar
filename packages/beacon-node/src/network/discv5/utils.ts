import type {Multiaddr} from "@multiformats/multiaddr";
import ipaddr from "ipaddr.js";
import {ENR} from "@chainsafe/enr";
import {BeaconConfig} from "@lodestar/config";
import {IClock} from "../../util/clock.js";
import {ENRKey} from "../metadata.js";

export enum ENRRelevance {
  no_transport = "no_transport",
  no_eth2 = "no_eth2",
  // biome-ignore lint/style/useNamingConvention: Need to use the this name for network convention
  unknown_forkDigest = "unknown_forkDigest",
  current_fork_mismatch = "current_fork_mismatch",
  relevant = "relevant",
}

export enum AddressScope {
  Public,
  Private,
  Loopback,
}

export function getAddressScope(ip: string): AddressScope | undefined {
  switch (ipaddr.process(ip).range()) {
    case "unicast":
      return AddressScope.Public;
    case "private":
    case "uniqueLocal":
    case "linkLocal":
    case "carrierGradeNat":
      return AddressScope.Private;
    case "loopback":
      return AddressScope.Loopback;
    default:
      return undefined;
  }
}

/** Explicitly configured ENRs may use any endpoint. Referrals must stay within the responder's scope. */
export function getENRMultiaddr(
  enr: ENR,
  transport: "tcp" | "quic",
  responderScope?: AddressScope
): Multiaddr | undefined {
  const protocols = transport === "tcp" ? (["tcp4", "tcp6"] as const) : (["quic4", "quic6"] as const);
  for (const protocol of protocols) {
    try {
      const addr = enr.getLocationMultiaddr(protocol);
      const ip = addr?.getComponents()[0]?.value;
      if (addr && ip) {
        if (responderScope === undefined) return addr;
        const scope = getAddressScope(ip);
        if (scope !== undefined && scope <= responderScope) return addr;
      }
    } catch {
      // A malformed endpoint in one family does not invalidate the other family's endpoint.
    }
  }
  return undefined;
}

export function enrRelevance(
  enr: ENR,
  config: BeaconConfig,
  clock: IClock,
  responderScope?: AddressScope
): ENRRelevance {
  if (!getENRMultiaddr(enr, "tcp", responderScope) && !getENRMultiaddr(enr, "quic", responderScope)) {
    return ENRRelevance.no_transport;
  }

  // Check if the ENR.eth2 field matches and is of interest
  const eth2 = enr.kvs.get(ENRKey.eth2);
  if (!eth2) {
    return ENRRelevance.no_eth2;
  }

  // Fast de-serialization without SSZ
  const forkDigest = eth2.slice(0, 4);
  // Check if forkDigest matches any of our known forks.
  const {fork: forkName} = config.forkDigest2ForkBoundaryOption(forkDigest) ?? {};
  if (forkName === undefined) {
    return ENRRelevance.unknown_forkDigest;
  }

  // Check if fork digest's fork matches ours
  const currentSlot = clock.slotWithFutureTolerance(config.MAXIMUM_GOSSIP_CLOCK_DISPARITY / 1000);
  const localForkInfo = config.getForkInfo(currentSlot);
  // We only connect if the ENR's fork matches our current fork.
  // We also allow it to be the previous fork due to delay and infrequent update of DHT.
  if (forkName !== localForkInfo.name && forkName !== localForkInfo.prevForkName) {
    return ENRRelevance.current_fork_mismatch;
  }

  // TODO: If we have next fork scheduled, check if next fork info matches ours
  // const enrForkId = ssz.phase0.ENRForkID.deserialize(eth2);

  return ENRRelevance.relevant;
}
