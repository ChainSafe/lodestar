import {routes} from "@lodestar/api";
import {ApplicationMethods} from "@lodestar/api/server";
import {isForkPostGloas} from "@lodestar/params";
import {computeStartSlotAtEpoch, isIzarUpgradeEpoch} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {ApiOptions} from "../../options.js";
import {ApiError} from "../errors.js";
import {ApiModules} from "../types.js";
import {getBeaconBlockApi} from "./blocks/index.js";
import {getBeaconPoolApi} from "./pool/index.js";
import {getBeaconRewardsApi} from "./rewards/index.js";
import {getBeaconStateApi} from "./state/index.js";

export function getBeaconApi(
  opts: ApiOptions,
  modules: Pick<ApiModules, "chain" | "config" | "logger" | "metrics" | "network" | "db" | "sync">
): ApplicationMethods<routes.beacon.Endpoints> {
  const block = getBeaconBlockApi(opts, modules);
  const pool = getBeaconPoolApi(modules);
  const state = getBeaconStateApi(modules);
  const rewards = getBeaconRewardsApi(modules);

  const {chain, config} = modules;

  return {
    ...block,
    ...pool,
    ...state,
    ...rewards,

    async getGenesis() {
      return {
        data: {
          genesisForkVersion: config.GENESIS_FORK_VERSION,
          genesisTime: chain.genesisTime,
          genesisValidatorsRoot: chain.genesisValidatorsRoot,
        },
      };
    },

    async getProposerPreferences({slot, dependentRoot}) {
      // Preferences are broadcast up to one epoch ahead of their proposal slot, the first ones before Gloas is active
      const {currentEpoch} = chain.clock;
      // There are none for the upgrade epoch of Izar, the ones known in the epoch before it have BLS signatures
      const epoch = isIzarUpgradeEpoch(config, currentEpoch + 1) ? currentEpoch : currentEpoch + 1;
      const fork = config.getForkName(slot ?? computeStartSlotAtEpoch(epoch));
      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `Proposer preferences are not supported before Gloas fork=${fork}`);
      }

      const preferences = chain.proposerPreferencesPool.getAll(slot, dependentRoot && toRootHex(dependentRoot));
      return {data: preferences, meta: {version: fork}};
    },
  };
}
