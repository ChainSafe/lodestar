import {ChainForkConfig} from "@lodestar/config";
import {EFFECTIVE_BALANCE_INCREMENT, ForkAll, ForkSeq} from "@lodestar/params";
import {Epoch, SSZTypesFor, Slot, izar, phase0, ssz} from "@lodestar/types";
import {bytesToInt} from "@lodestar/utils";

const UINT64_SIZE = 8;
const ROOT_SIZE = 32;

/**
 * A validator record ends with the same fields at every fork, Izar changes the ones before them
 * ```
 *   effective_balance: Gwei [fixed - 8 bytes]
 *   slashed: boolean [fixed - 1 byte]
 *   activation_eligibility_epoch: Epoch [fixed - 8 bytes]
 *   activation_epoch: Epoch [fixed - 8 bytes]
 *   exit_epoch: Epoch [fixed - 8 bytes]
 *   withdrawable_epoch: Epoch [fixed - 8 bytes]
 * ```
 */
const VALIDATOR_EXIT_EPOCH_OFFSET_FROM_END = UINT64_SIZE + UINT64_SIZE;
const VALIDATOR_ACTIVATION_EPOCH_OFFSET_FROM_END = VALIDATOR_EXIT_EPOCH_OFFSET_FROM_END + UINT64_SIZE;
const VALIDATOR_EFFECTIVE_BALANCE_OFFSET_FROM_END =
  VALIDATOR_ACTIVATION_EPOCH_OFFSET_FROM_END + UINT64_SIZE + 1 + UINT64_SIZE;

const PUBKEY_SIZE = 48;
/** Size of a validator record before Izar */
export const VALIDATOR_BYTES_SIZE = PUBKEY_SIZE + ROOT_SIZE + VALIDATOR_EFFECTIVE_BALANCE_OFFSET_FROM_END;

/**
 * ```
 * class BeaconState(Container):
 *   genesis_time: uint64 [fixed - 8 bytes]
 *   genesis_validators_root: Root [fixed - 32 bytes]
 *   slot: Slot [fixed - 8 bytes]
 *   ...
 * ```
 */
const STATE_GENESIS_TIME_OFFSET = 0;
const STATE_GENESIS_VALIDATORS_ROOT_OFFSET = STATE_GENESIS_TIME_OFFSET + UINT64_SIZE;
const STATE_SLOT_OFFSET = STATE_GENESIS_VALIDATORS_ROOT_OFFSET + ROOT_SIZE;

export function getForkFromStateBytes(config: ChainForkConfig, bytes: Uint8Array): ForkSeq {
  const slot = bytesToInt(bytes.subarray(STATE_SLOT_OFFSET, STATE_SLOT_OFFSET + UINT64_SIZE));
  return config.getForkSeq(slot);
}

export function getStateTypeFromBytes(config: ChainForkConfig, bytes: Uint8Array): SSZTypesFor<ForkAll, "BeaconState"> {
  const slot = getStateSlotFromBytes(bytes);
  return config.getForkTypes(slot).BeaconState;
}

export function getStateSlotFromBytes(bytes: Uint8Array): Slot {
  return bytesToInt(bytes.subarray(STATE_SLOT_OFFSET, STATE_SLOT_OFFSET + UINT64_SIZE));
}

export type StateBytesMetadata = {slot: Slot; genesisTime: number; genesisValidatorsRoot: Uint8Array};

export function readBeaconStateBytesMetadata(bytes: Uint8Array): StateBytesMetadata | null {
  if (bytes.length < STATE_SLOT_OFFSET + UINT64_SIZE) {
    return null;
  }
  const data = {uint8Array: bytes, dataView: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)};
  return {
    genesisTime: ssz.UintNum64.value_deserializeFromBytes(
      data,
      STATE_GENESIS_TIME_OFFSET,
      STATE_GENESIS_TIME_OFFSET + UINT64_SIZE
    ),
    genesisValidatorsRoot: Uint8Array.from(
      bytes.subarray(STATE_GENESIS_VALIDATORS_ROOT_OFFSET, STATE_GENESIS_VALIDATORS_ROOT_OFFSET + ROOT_SIZE)
    ),
    slot: ssz.Slot.value_deserializeFromBytes(data, STATE_SLOT_OFFSET, STATE_SLOT_OFFSET + UINT64_SIZE),
  };
}

/** Read only the validator fields needed for weak subjectivity, without allocating validator objects. */
export function scanActiveValidatorsFromStateBytes(
  stateBytes: Uint8Array,
  stateType: SSZTypesFor<ForkAll, "BeaconState">,
  epoch: Epoch
): {activeValidatorCount: number; totalActiveBalanceIncrements: number} | null {
  const range = getValidatorsRangeFromStateBytes(stateBytes, stateType);
  if (range === null) {
    return null;
  }

  const data = {
    uint8Array: stateBytes,
    dataView: new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength),
  };
  let activeValidatorCount = 0;
  let totalActiveBalanceIncrements = 0;
  for (let end = range.start + range.recordSize; end <= range.end; end += range.recordSize) {
    const activationEpoch = ssz.EpochInf.value_deserializeFromBytes(
      data,
      end - VALIDATOR_ACTIVATION_EPOCH_OFFSET_FROM_END,
      end - VALIDATOR_ACTIVATION_EPOCH_OFFSET_FROM_END + UINT64_SIZE
    );
    const exitEpoch = ssz.EpochInf.value_deserializeFromBytes(
      data,
      end - VALIDATOR_EXIT_EPOCH_OFFSET_FROM_END,
      end - VALIDATOR_EXIT_EPOCH_OFFSET_FROM_END + UINT64_SIZE
    );
    if (activationEpoch <= epoch && epoch < exitEpoch) {
      activeValidatorCount++;
      const effectiveBalance = ssz.UintNum64.value_deserializeFromBytes(
        data,
        end - VALIDATOR_EFFECTIVE_BALANCE_OFFSET_FROM_END,
        end - VALIDATOR_EFFECTIVE_BALANCE_OFFSET_FROM_END + UINT64_SIZE
      );
      totalActiveBalanceIncrements += Math.floor(effectiveBalance / EFFECTIVE_BALANCE_INCREMENT);
    }
  }
  return {activeValidatorCount, totalActiveBalanceIncrements: Math.max(1, totalActiveBalanceIncrements)};
}

export function getValidatorCountFromStateBytes(config: ChainForkConfig, stateBytes: Uint8Array): number | null {
  const range = getValidatorsRangeFromStateBytes(stateBytes, getStateTypeFromBytes(config, stateBytes));
  // A non-null range always holds a whole number of validator records, so the division is exact
  return range === null ? null : (range.end - range.start) / range.recordSize;
}

/** Returns null if the index is not in the registry. */
export function getValidatorPubkeyFromStateBytes(
  config: ChainForkConfig,
  stateBytes: Uint8Array,
  index: number
): Uint8Array | null {
  return getValidatorFromStateBytes(config, stateBytes, index)?.pubkey ?? null;
}

/** Returns null if the index is not in the registry. */
export function getValidatorFromStateBytes(
  config: ChainForkConfig,
  stateBytes: Uint8Array,
  index: number
): phase0.Validator | izar.Validator | null {
  const stateType = getStateTypeFromBytes(config, stateBytes);
  const range = getValidatorsRangeFromStateBytes(stateBytes, stateType);
  if (range === null) {
    return null;
  }
  const start = range.start + index * range.recordSize;
  if (index < 0 || start >= range.end) {
    return null;
  }
  return getValidatorType(stateType).deserialize(stateBytes.subarray(start, start + range.recordSize));
}

function getValidatorType(stateType: SSZTypesFor<ForkAll, "BeaconState">): (typeof ssz)[ForkAll]["Validator"] {
  return (stateType as (typeof ssz)[ForkAll]["BeaconState"]).fields.validators.elementType;
}

function getValidatorsRangeFromStateBytes(
  stateBytes: Uint8Array,
  stateType: SSZTypesFor<ForkAll, "BeaconState">
): {start: number; end: number; recordSize: number} | null {
  let range: {start: number; end: number};
  try {
    const containerType = stateType as (typeof ssz)[ForkAll]["BeaconState"];
    const dataView = new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength);
    const ranges = containerType.getFieldRanges(dataView, 0, stateBytes.length);
    range = ranges[Object.keys(containerType.fields).indexOf("validators")];
  } catch {
    return null;
  }
  if (!range || range.start < 0 || range.end > stateBytes.length || range.end < range.start) {
    return null;
  }
  const recordSize = getValidatorType(stateType).fixedSize;
  if (recordSize === null || (range.end - range.start) % recordSize !== 0) {
    return null;
  }
  return {start: range.start, end: range.end, recordSize};
}
