import {ContainerType, UintNumberType, ValueOf} from "@chainsafe/ssz";
import {UintNum64, ValidatorIndex} from "../sszTypes.js";
import {ArrayOf} from "./array.js";

/** Signed int64 for JSON only, SSZ serialization of negative values is not supported */
class IntNumber64Type extends UintNumberType {
  fromJson(json: unknown): number {
    const num = typeof json === "string" ? Number.parseInt(json, 10) : json;
    if (typeof num !== "number" || !Number.isSafeInteger(num)) {
      throw Error(`JSON invalid int64 value ${json}`);
    }
    return num;
  }
}

const IntNum64 = new IntNumber64Type(8, {typeName: "int64"});

export const BlockRewardsType = new ContainerType(
  {
    /** Proposer of the block, the proposer index who receives these rewards */
    proposerIndex: ValidatorIndex,
    /** Total block reward, equal to attestations + sync_aggregate + proposer_slashings + attester_slashings */
    total: UintNum64,
    /** Block reward component due to included attestations */
    attestations: UintNum64,
    /** Block reward component due to included sync_aggregate */
    syncAggregate: UintNum64,
    /** Block reward component due to included proposer_slashings */
    proposerSlashings: UintNum64,
    /** Block reward component due to included attester_slashings */
    attesterSlashings: UintNum64,
  },
  {jsonCase: "eth2"}
);

export const AttestationsRewardType = new ContainerType(
  {
    /** Reward for head vote. Could be negative to indicate penalty */
    head: IntNum64,
    /** Reward for target vote. Could be negative to indicate penalty */
    target: IntNum64,
    /** Reward for source vote. Could be negative to indicate penalty */
    source: IntNum64,
    /** Inclusion delay reward (phase0 only) */
    inclusionDelay: UintNum64,
    /** Inactivity penalty. Should be a negative number to indicate penalty */
    inactivity: IntNum64,
  },
  {jsonCase: "eth2"}
);

export const IdealAttestationsRewardsType = new ContainerType(
  {
    ...AttestationsRewardType.fields,
    effectiveBalance: UintNum64,
  },
  {jsonCase: "eth2"}
);

export const TotalAttestationsRewardsType = new ContainerType(
  {
    ...AttestationsRewardType.fields,
    validatorIndex: ValidatorIndex,
  },
  {jsonCase: "eth2"}
);

export const AttestationsRewardsType = new ContainerType(
  {
    idealRewards: ArrayOf(IdealAttestationsRewardsType),
    totalRewards: ArrayOf(TotalAttestationsRewardsType),
  },
  {jsonCase: "eth2"}
);

export const SyncCommitteeRewardsType = ArrayOf(
  new ContainerType(
    {
      validatorIndex: ValidatorIndex,
      reward: IntNum64,
    },
    {jsonCase: "eth2"}
  )
);

/**
 * Rewards info for a single block. Every reward value is in Gwei.
 */
export type BlockRewards = ValueOf<typeof BlockRewardsType>;

/**
 * Rewards for a single set of (ideal or actual depending on usage) attestations. Reward value is in Gwei
 */
export type AttestationsReward = ValueOf<typeof AttestationsRewardType>;

/**
 * Rewards info for ideal attestations ie. Maximum rewards could be earned by making timely head, target and source vote.
 * From Izar these are the rewards of a core validator. Those of an unslashed orbit validator are multiplied by the
 * orbit's candidate count over its size, so they can exceed the ideal rewards.
 * `effectiveBalance` is in Gwei
 */
export type IdealAttestationsReward = ValueOf<typeof IdealAttestationsRewardsType>;

/**
 * Rewards info for actual attestations
 */
export type TotalAttestationsReward = ValueOf<typeof TotalAttestationsRewardsType>;

export type AttestationsRewards = ValueOf<typeof AttestationsRewardsType>;

/**
 * Rewards info for sync committee participation. Every reward value is in Gwei.
 * Note: In the case that block proposer is present in `SyncCommitteeRewards`, the reward value only reflects rewards for
 * participating in sync committee. Please refer to `BlockRewards.syncAggregate` for rewards of proposer including sync committee
 * outputs into their block
 */
export type SyncCommitteeRewards = ValueOf<typeof SyncCommitteeRewardsType>;
