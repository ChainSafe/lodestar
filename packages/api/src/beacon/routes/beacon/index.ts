import {ValueOf} from "@chainsafe/ssz";
import {ChainForkConfig} from "@lodestar/config";
import {isForkPostIzar} from "@lodestar/params";
import {ArrayOf, Root, Slot, phase0, ssz} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {
  EmptyArgs,
  EmptyMeta,
  EmptyMetaCodec,
  EmptyRequest,
  EmptyRequestCodec,
  WithVersion,
} from "../../../utils/codecs.js";
import {VersionCodec, VersionMeta} from "../../../utils/metadata.js";
import {Schema} from "../../../utils/schema.js";
import {Endpoint, RouteDefinitions} from "../../../utils/types.js";
import * as block from "./block.js";
import * as pool from "./pool.js";
import * as rewards from "./rewards.js";
import * as state from "./state.js";

export type {BlockHeaderResponse, BlockId} from "./block.js";
export {BroadcastValidation} from "./block.js";
// TODO: Review if re-exporting all these types is necessary
export type {
  BuilderId,
  BuilderResponse,
  BuilderStatus,
  EpochCommitteeResponse,
  EpochSyncCommitteeResponse,
  FinalityCheckpoints,
  StateId,
  ValidatorBalance,
  ValidatorId,
  ValidatorIdentities,
  ValidatorResponse,
  ValidatorStatus,
  ValidatorStatusFilter,
} from "./state.js";
// NOTE: We choose to split the block, pool, state and rewards namespaces so the files are not too big.
// However, for a consumer all these methods are within the same service "beacon"
export {block, pool, rewards, state};

const SignedProposerPreferencesListType = ArrayOf(ssz.gloas.SignedProposerPreferences);
const SignedProposerPreferencesListTypeIzar = ArrayOf(ssz.izar.SignedProposerPreferences);

type SignedProposerPreferencesList = ValueOf<typeof SignedProposerPreferencesListType>;

export type Endpoints = block.Endpoints &
  pool.Endpoints &
  state.Endpoints &
  rewards.Endpoints & {
    getGenesis: Endpoint<
      // ⏎
      "GET",
      EmptyArgs,
      EmptyRequest,
      phase0.Genesis,
      EmptyMeta
    >;

    /**
     * Get proposer preferences
     * Retrieves the signed proposer preferences known by the node for upcoming proposal slots.
     */
    getProposerPreferences: Endpoint<
      "GET",
      {slot?: Slot; dependentRoot?: Root},
      {query: {slot?: number; dependent_root?: string}},
      SignedProposerPreferencesList,
      VersionMeta
    >;
  };

export function getDefinitions(config: ChainForkConfig): RouteDefinitions<Endpoints> {
  return {
    getGenesis: {
      url: "/eth/v1/beacon/genesis",
      method: "GET",
      req: EmptyRequestCodec,
      resp: {
        data: ssz.phase0.Genesis,
        meta: EmptyMetaCodec,
      },
    },
    getProposerPreferences: {
      url: "/eth/v1/beacon/proposer_preferences",
      method: "GET",
      req: {
        writeReq: ({slot, dependentRoot}) => ({
          query: {slot, dependent_root: dependentRoot && toRootHex(dependentRoot)},
        }),
        parseReq: ({query}) => ({
          slot: query.slot,
          dependentRoot: query.dependent_root ? fromHex(query.dependent_root) : undefined,
        }),
        schema: {query: {slot: Schema.Uint, dependent_root: Schema.String}},
      },
      resp: {
        data: WithVersion((fork) =>
          isForkPostIzar(fork) ? SignedProposerPreferencesListTypeIzar : SignedProposerPreferencesListType
        ),
        meta: VersionCodec,
      },
    },
    ...block.getDefinitions(config),
    ...pool.getDefinitions(config),
    ...state.getDefinitions(config),
    ...rewards.getDefinitions(config),
  };
}
