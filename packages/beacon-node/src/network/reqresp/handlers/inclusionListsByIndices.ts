import {PeerId} from "@libp2p/interface";
import {ForkName} from "@lodestar/params";
import {ResponseOutgoing} from "@lodestar/reqresp";
import {computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {heze, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {IBeaconChain} from "../../../chain/index.js";
import {prettyPrintPeerId} from "../../util.js";

/**
 * Only lists that passed gossip validation are stored and the store skips equivocators, so the spec's
 * "SHOULD NOT respond with lists that fail gossip validation or are from equivocators" holds by construction.
 */
export async function* onInclusionListsByIndices(
  requestBody: heze.InclusionListsByIndicesRequest,
  chain: IBeaconChain,
  peerId: PeerId,
  peerClient: string
): AsyncIterable<ResponseOutgoing> {
  const {slot, dependentRoot, indices} = requestBody;

  const minimumRequestSlot = Math.max(
    chain.clock.currentSlot - chain.config.MIN_SLOTS_FOR_INCLUSION_LISTS_REQUESTS,
    computeStartSlotAtEpoch(chain.config.HEZE_FORK_EPOCH)
  );
  if (slot < minimumRequestSlot) {
    chain.logger.debug("Cannot serve InclusionListsByIndices: slot below minimum request slot", {
      slot,
      minimumRequestSlot,
      peer: prettyPrintPeerId(peerId),
      client: peerClient,
    });
    return;
  }

  const signedInclusionLists = chain.inclusionListStore.getByIndices(slot, toRootHex(dependentRoot), indices);

  const boundary = chain.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot));
  const sszType = boundary.fork === ForkName.pq ? ssz.pq.SignedInclusionList : ssz.heze.SignedInclusionList;
  for (const signedInclusionList of signedInclusionLists.slice(0, chain.config.MAX_REQUEST_INCLUSION_LIST)) {
    yield {
      data: sszType.serialize(signedInclusionList),
      boundary,
    };
  }
}
