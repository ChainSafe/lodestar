import {ForkName, ForkPostGloas} from "@lodestar/params";

export function getEnvelopeFork(message: object): ForkPostGloas {
  return "omissionClaims" in message ? ForkName.heze : ForkName.gloas;
}
