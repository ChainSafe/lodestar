import {INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {heze} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";

/** EIP-8369 omission claim as sent over JSON-RPC: transaction hash plus QUANTITY evaluation index */
export type OmissionClaimRpc = {transactionHash: string; evaluationIndex: string};

export function parseOmissionClaims(claims: OmissionClaimRpc[]): heze.OmissionClaim[] {
  return claims.map((claim) => ({
    transactionHash: fromHex(claim.transactionHash),
    evaluationIndex: BigInt(claim.evaluationIndex),
  }));
}

export function serializeOmissionClaims(claims: heze.OmissionClaim[]): OmissionClaimRpc[] {
  return claims.map((claim) => ({
    transactionHash: toRootHex(claim.transactionHash),
    evaluationIndex: `0x${claim.evaluationIndex.toString(16)}`,
  }));
}

export function emptyInclusionLists(): Uint8Array[][] {
  return Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, () => []);
}
