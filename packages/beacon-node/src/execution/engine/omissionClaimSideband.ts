import {INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {gloas} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";

/** EIP-8369 omission claim as sent over JSON-RPC: transaction hash plus QUANTITY evaluation index */
export type OmissionClaimRpc = {transactionHash: string; evaluationIndex: string};

const MAX_ENTRIES = 256;

const omissionClaimsByBlockHash = new Map<string, OmissionClaimRpc[]>();

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key.toLowerCase(), value);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function recordOmissionClaims(blockHash: string, claims: OmissionClaimRpc[]): void {
  setBounded(omissionClaimsByBlockHash, blockHash, claims);
}

export function getOmissionClaims(blockHash: string): OmissionClaimRpc[] {
  return omissionClaimsByBlockHash.get(blockHash.toLowerCase()) ?? [];
}

export function parseOmissionClaims(claims: OmissionClaimRpc[]): gloas.OmissionClaim[] {
  return claims.map((claim) => ({
    transactionHash: fromHex(claim.transactionHash),
    evaluationIndex: BigInt(claim.evaluationIndex),
  }));
}

export function omissionClaimsForEnvelope(blockHash: string): gloas.OmissionClaim[] {
  return parseOmissionClaims(getOmissionClaims(blockHash));
}

export function serializeOmissionClaims(claims: gloas.OmissionClaim[]): OmissionClaimRpc[] {
  return claims.map((claim) => ({
    transactionHash: toRootHex(claim.transactionHash),
    evaluationIndex: `0x${claim.evaluationIndex.toString(16)}`,
  }));
}

export function emptyInclusionLists(): Uint8Array[][] {
  return Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, () => []);
}
