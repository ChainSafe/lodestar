import {ChainForkConfig} from "@lodestar/config";
import {LightClientFinalityUpdate} from "@lodestar/types";
import {assertLightClientServer} from "../../node/utils/lightclient.js";
import {hasSyncCommitteeSupermajority} from "../lightClient/index.js";
import {GossipAction} from "../errors/index.js";
import {LightClientError, LightClientErrorCode} from "../errors/lightClientError.js";
import {IBeaconChain} from "../interface.js";
import {updateReceivedTooEarly} from "./lightClientOptimisticUpdate.js";

// https://github.com/ethereum/consensus-specs/blob/v1.6.1/specs/altair/light-client/p2p-interface.md#light_client_finality_update
export function validateLightClientFinalityUpdate(
  config: ChainForkConfig,
  chain: IBeaconChain,
  gossipedFinalityUpdate: LightClientFinalityUpdate
): void {
  assertLightClientServer(chain.lightClientServer);

  // [IGNORE] The finalized_header.beacon.slot is greater than that of all previously forwarded finality_updates,
  // or it matches the highest previously forwarded slot and also has a sync_aggregate indicating supermajority
  // (> 2/3) sync committee participation while the previously forwarded finality_update for that slot did not.
  const gossipedFinalitySlot = gossipedFinalityUpdate.finalizedHeader.beacon.slot;
  const gossipedHasSupermajority = hasSyncCommitteeSupermajority(
    gossipedFinalityUpdate.syncAggregate.syncCommitteeBits
  );
  const latestForwarded = chain.lightClientServer.getLatestForwardedFinality();

  if (latestForwarded !== null) {
    const isNewerSlot = gossipedFinalitySlot > latestForwarded.slot;
    const isSupermajorityUpgrade =
      gossipedFinalitySlot === latestForwarded.slot &&
      gossipedHasSupermajority &&
      !latestForwarded.hasSupermajority;

    if (!isNewerSlot && !isSupermajorityUpgrade) {
      throw new LightClientError(GossipAction.IGNORE, {
        code: LightClientErrorCode.FINALITY_UPDATE_ALREADY_FORWARDED,
      });
    }
  }

  // [IGNORE] The finality_update is received after the block at signature_slot was given enough time to propagate
  // through the network -- i.e. validate that `get_sync_message_due_ms(epoch)`
  // milliseconds (with a `MAXIMUM_GOSSIP_CLOCK_DISPARITY` allowance) has
  // transpired since the start of `signature_slot`.
  if (updateReceivedTooEarly(config, chain.clock, gossipedFinalityUpdate)) {
    throw new LightClientError(GossipAction.IGNORE, {
      code: LightClientErrorCode.FINALITY_UPDATE_RECEIVED_TOO_EARLY,
    });
  }

  // [IGNORE] The received finality_update matches the locally computed one exactly
  const localFinalityUpdate = chain.lightClientServer.getFinalityUpdate();
  const sszType = config.getPostAltairForkTypes(
    gossipedFinalityUpdate.attestedHeader.beacon.slot
  ).LightClientFinalityUpdate;
  if (localFinalityUpdate === null || !sszType.equals(gossipedFinalityUpdate, localFinalityUpdate)) {
    throw new LightClientError(GossipAction.IGNORE, {
      code: LightClientErrorCode.FINALITY_UPDATE_NOT_MATCHING_LOCAL,
    });
  }

  // Validation succeeded: this update will be forwarded on the network.
  chain.lightClientServer.markFinalityUpdateForwarded(gossipedFinalityUpdate);
}
