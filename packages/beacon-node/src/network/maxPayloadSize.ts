import {ChainConfig} from "@lodestar/config";
import {ForkName, isForkPostHeze} from "@lodestar/params";

const MAX_OMISSION_CLAIMS = 4096;
const OMISSION_CLAIM_SIZE = 40;
const SSZ_OFFSET_SIZE = 4;

export const MAX_PAYLOAD_SIZE_HEZE_ALLOWANCE = OMISSION_CLAIM_SIZE * MAX_OMISSION_CLAIMS + SSZ_OFFSET_SIZE;

export function getMaxPayloadSize(config: Pick<ChainConfig, "MAX_PAYLOAD_SIZE">, fork: ForkName): number {
  return isForkPostHeze(fork) ? config.MAX_PAYLOAD_SIZE + MAX_PAYLOAD_SIZE_HEZE_ALLOWANCE : config.MAX_PAYLOAD_SIZE;
}
