import {beaconChain} from "@lodestar/native/beacon-chain";
import {pubkeyCache} from "@lodestar/native/pubkeys";

// Unit-test files create independent beacon states. Reset at file setup so a
// registry or chain config from a prior file in the same Vitest worker cannot leak into this one.
pubkeyCache.reset();
beaconChain.resetConfig();
