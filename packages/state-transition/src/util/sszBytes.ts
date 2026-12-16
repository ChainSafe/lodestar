import {ChainForkConfig} from "@lodestar/config";
import {
  EFFECTIVE_BALANCE_INCREMENT,
  ForkAll,
  ForkSeq,
  XMSS_DEPOSIT_PREFIX_LENGTH,
  XMSS_PUBKEY_SIZE,
} from "@lodestar/params";
import {Epoch, SSZTypesFor, Slot, izar, phase0, ssz} from "@lodestar/types";
import {bytesToInt} from "@lodestar/utils";

const UINT64_SIZE = 8;
const ROOT_SIZE = 32;

/**
 * ```
 * class Validator(Container):
 *   pubkey: BLSPubkey [fixed - 48 bytes]
 *   withdrawal_credentials: Bytes32 [fixed - 32 bytes]
 *   effective_balance: Gwei [fixed - 8 bytes]
 *   slashed: boolean [fixed - 1 byte]
 *   activation_eligibility_epoch: Epoch [fixed - 8 bytes]
 *   activation_epoch: Epoch [fixed - 8 bytes]
 *   exit_epoch: Epoch [fixed - 8 bytes]
 *   withdrawable_epoch: Epoch [fixed - 8 bytes]
 * ```
 */
const PUBKEY_SIZE = 48;
const VALIDATOR_EFFECTIVE_BALANCE_OFFSET = PUBKEY_SIZE + ROOT_SIZE;
const VALIDATOR_ACTIVATION_EPOCH_OFFSET = VALIDATOR_EFFECTIVE_BALANCE_OFFSET + UINT64_SIZE + 1 + UINT64_SIZE;
const VALIDATOR_EXIT_EPOCH_OFFSET = VALIDATOR_ACTIVATION_EPOCH_OFFSET + UINT64_SIZE;
export const VALIDATOR_BYTES_SIZE = VALIDATOR_EXIT_EPOCH_OFFSET + UINT64_SIZE + UINT64_SIZE;

/**
 * An Izar validator starts with a leanXMSS public key and a VRF root where earlier validators have a BLS public key,
 * and its other fields follow in the same order, so they sit `keysSize - PUBKEY_SIZE` bytes further.
 */
type ValidatorLayout = {size: number; keysSize: number; shift: number};

function getValidatorLayout(stateType: SSZTypesFor<ForkAll, "BeaconState">): ValidatorLayout {
  const size =
    (stateType as typeof ssz.phase0.BeaconState).fields.validators.elementType.fixedSize ?? VALIDATOR_BYTES_SIZE;
  const keysSize = PUBKEY_SIZE + size - VALIDATOR_BYTES_SIZE;
  return {size, keysSize, shift: keysSize - PUBKEY_SIZE};
}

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
  const {size, shift} = range.layout;

  const data = {
    uint8Array: stateBytes,
    dataView: new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength),
  };
  let activeValidatorCount = 0;
  let totalActiveBalanceIncrements = 0;
  for (let start = range.start; start < range.end; start += size) {
    const offset = start + shift;
    const activationEpoch = ssz.EpochInf.value_deserializeFromBytes(
      data,
      offset + VALIDATOR_ACTIVATION_EPOCH_OFFSET,
      offset + VALIDATOR_ACTIVATION_EPOCH_OFFSET + UINT64_SIZE
    );
    const exitEpoch = ssz.EpochInf.value_deserializeFromBytes(
      data,
      offset + VALIDATOR_EXIT_EPOCH_OFFSET,
      offset + VALIDATOR_EXIT_EPOCH_OFFSET + UINT64_SIZE
    );
    if (activationEpoch <= epoch && epoch < exitEpoch) {
      activeValidatorCount++;
      const effectiveBalance = ssz.UintNum64.value_deserializeFromBytes(
        data,
        offset + VALIDATOR_EFFECTIVE_BALANCE_OFFSET,
        offset + VALIDATOR_EFFECTIVE_BALANCE_OFFSET + UINT64_SIZE
      );
      totalActiveBalanceIncrements += Math.floor(effectiveBalance / EFFECTIVE_BALANCE_INCREMENT);
    }
  }
  return {activeValidatorCount, totalActiveBalanceIncrements: Math.max(1, totalActiveBalanceIncrements)};
}

export function getValidatorCountFromStateBytes(config: ChainForkConfig, stateBytes: Uint8Array): number | null {
  const range = getValidatorsRangeFromStateBytes(stateBytes, getStateTypeFromBytes(config, stateBytes));
  // A non-null range always holds a whole number of validator records, so the division is exact
  return range === null ? null : (range.end - range.start) / range.layout.size;
}

/**
 * The public key in the form the pubkey cache keeps: a view into `stateBytes` for a BLS key, a copy behind
 * `XMSS_DEPOSIT_PREFIX` for a leanXMSS key. Null if the index is not in the registry.
 */
export function getValidatorPubkeyFromStateBytes(
  config: ChainForkConfig,
  stateBytes: Uint8Array,
  index: number
): Uint8Array | null {
  const range = getValidatorsRangeFromStateBytes(stateBytes, getStateTypeFromBytes(config, stateBytes));
  if (range === null) {
    return null;
  }
  const {size, shift} = range.layout;
  const start = range.start + index * size;
  if (index < 0 || start >= range.end) {
    return null;
  }
  if (shift === 0) {
    return stateBytes.subarray(start, start + PUBKEY_SIZE);
  }
  const pubkey = new Uint8Array(PUBKEY_SIZE);
  pubkey.set(stateBytes.subarray(start, start + XMSS_PUBKEY_SIZE), XMSS_DEPOSIT_PREFIX_LENGTH);
  return pubkey;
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
  const {size} = range.layout;
  const start = range.start + index * size;
  if (index < 0 || start >= range.end) {
    return null;
  }
  const validatorType = (stateType as typeof ssz.phase0.BeaconState | typeof ssz.izar.BeaconState).fields.validators
    .elementType;
  return validatorType.deserialize(stateBytes.subarray(start, start + size));
}

function getValidatorsRangeFromStateBytes(
  stateBytes: Uint8Array,
  stateType: SSZTypesFor<ForkAll, "BeaconState">
): {start: number; end: number; layout: ValidatorLayout} | null {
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
  const layout = getValidatorLayout(stateType);
  if ((range.end - range.start) % layout.size !== 0) {
    return null;
  }
  return {...range, layout};
}
