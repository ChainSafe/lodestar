import {PeerId} from "@libp2p/interface";
import {ResponseOutgoing} from "@lodestar/reqresp";
import {computeEpochAtSlot, getBlobDataRetentionStartEpoch} from "@lodestar/state-transition";
import {ColumnIndex, Root, RootHex} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {IBeaconChain} from "../../../chain/index.js";
import {IBeaconDb} from "../../../db/index.js";
import {DataColumnSidecarsByRootRequest} from "../../../util/types.js";
import {prettyPrintPeerId} from "../../util.js";
import {
  handleColumnSidecarUnavailability,
  validateRequestedDataColumns,
} from "../utils/dataColumnResponseValidation.js";

export async function* onDataColumnSidecarsByRoot(
  requestBody: DataColumnSidecarsByRootRequest,
  chain: IBeaconChain,
  db: IBeaconDb,
  peerId: PeerId,
  peerClient: string
): AsyncIterable<ResponseOutgoing> {
  // SPEC: minimum_request_epoch = max(current_epoch - MIN_EPOCHS_FOR_DATA_COLUMN_SIDECARS_REQUESTS, FULU_FORK_EPOCH)
  const currentEpoch = chain.clock.currentEpoch;
  const minimumRequestEpoch = Math.max(
    getBlobDataRetentionStartEpoch(chain.config, currentEpoch),
    chain.config.FULU_FORK_EPOCH
  );

  // A request may repeat roots and columns, serve each (blockRoot, column) pair once
  const columnsByRoot = new Map<RootHex, {blockRoot: Root; columns: Set<ColumnIndex>}>();
  for (const {blockRoot, columns} of requestBody) {
    const blockRootHex = toRootHex(blockRoot);
    const entry = columnsByRoot.get(blockRootHex);
    if (entry) {
      for (const column of columns) entry.columns.add(column);
    } else {
      columnsByRoot.set(blockRootHex, {blockRoot, columns: new Set(columns)});
    }
  }

  for (const [blockRootHex, {blockRoot, columns}] of columnsByRoot) {
    const requestedColumns = Array.from(columns);
    const availableColumns = validateRequestedDataColumns(chain, requestedColumns);
    if (availableColumns.length === 0) {
      continue;
    }

    const block = chain.forkChoice.getBlockHexDefaultStatus(blockRootHex);
    // If the block is not in fork choice, it may be finalized. Attempt to find its slot in block archive
    const slot = block ? block.slot : await db.blockArchive.getSlotByRoot(blockRoot);

    if (slot === null) {
      // We haven't seen the block
      continue;
    }

    if (slot < chain.earliestAvailableSlot) {
      chain.logger.verbose("Peer did not respect earliestAvailableSlot for DataColumnSidecarsByRoot", {
        peer: prettyPrintPeerId(peerId),
        client: peerClient,
      });
      continue;
    }

    const requestedEpoch = computeEpochAtSlot(slot);

    // SPEC: Clients MUST support requesting sidecars since minimum_request_epoch.
    // If any root in the request content references a block earlier than minimum_request_epoch, peers MAY respond with
    // error code 3: ResourceUnavailable or not include the data column sidecar in the response.
    // https://github.com/ethereum/consensus-specs/blob/v1.6.0-alpha.5/specs/fulu/p2p-interface.md#datacolumnsidecarsbyroot-v1
    if (requestedEpoch < minimumRequestEpoch) {
      continue;
    }

    const dataColumns = await chain.getSerializedDataColumnSidecars(slot, blockRootHex, availableColumns);

    const unavailableColumnIndices: ColumnIndex[] = [];
    for (let i = 0; i < dataColumns.length; i++) {
      const dataColumnBytes = dataColumns[i];
      if (dataColumnBytes) {
        yield {
          data: dataColumnBytes,
          boundary: chain.config.getForkBoundaryAtEpoch(requestedEpoch),
        };
      }

      // TODO: Check blobs for that block and respond resource_unavailable
      // After we have consensus from other teams on the specs
      else {
        unavailableColumnIndices.push(availableColumns[i]);
      }
    }

    if (unavailableColumnIndices.length) {
      const finalized = !block || (await db.blockArchive.getSlotByRoot(blockRoot)) === slot;
      await handleColumnSidecarUnavailability({
        chain,
        db,
        metrics: chain.metrics,
        slot,
        blockRoot,
        finalized,
        unavailableColumnIndices,
        requestedColumns,
        availableColumns,
      });
    }
  }
}
