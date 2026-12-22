import {parseProtocolID} from "@lodestar/reqresp";

/**
 * Identify advertises every libp2p protocol, including non-reqresp IDs such as `/ipfs/id/1.0.0`.
 * Parse failures are skipped so only Ethereum reqresp method names are returned.
 */
export function reqRespMethodsFromProtocolIds(protocolIds: readonly string[]): string[] {
  const methods = new Set<string>();
  for (const protocolId of protocolIds) {
    try {
      methods.add(parseProtocolID(protocolId).method);
    } catch {
      // Not an Ethereum reqresp protocol ID
    }
  }
  return Array.from(methods);
}
