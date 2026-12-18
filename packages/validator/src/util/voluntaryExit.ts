import {ChainForkConfig} from "@lodestar/config";
import {computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, Slot} from "@lodestar/types";

/**
 * Return the slot whose fork selects the signature domain of a voluntary exit for `exitEpoch` signed at `currentSlot`.
 *
 * From Deneb on, a voluntary exit is verified with the Capella fork version whatever its epoch (EIP-7044),
 * so an exit for an epoch before Deneb that is signed on a Deneb chain takes the domain of the current slot.
 */
export function getVoluntaryExitDomainSlot(config: ChainForkConfig, exitEpoch: Epoch, currentSlot: Slot): Slot {
  const exitSlot = computeStartSlotAtEpoch(exitEpoch);
  return computeEpochAtSlot(currentSlot) >= config.DENEB_FORK_EPOCH ? currentSlot : exitSlot;
}
