import {routes} from "@lodestar/api";
import {ApiError, ApplicationMethods} from "@lodestar/api/server";
import {ExecutionStatus, PayloadStatus, ProtoBlock} from "@lodestar/fork-choice";
import {ForkPostDeneb, ZERO_HASH_HEX, isForkPostDeneb, isForkPostFulu, isForkPostGloas} from "@lodestar/params";
import {computeTimeAtSlot} from "@lodestar/state-transition";
import {BeaconState, DataColumnSidecar, DataColumnSidecars, type SignedBeaconBlock, sszTypesFor} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {getBlobKzgCommitments} from "../../../util/dataColumns.js";
import {isOptimisticBlock} from "../../../util/forkChoice.js";
import {getStateSlotFromBytes} from "../../../util/multifork.js";
import {getBlockResponse, getRetainedCanonicalNode} from "../beacon/blocks/utils.js";
import {getStateResponseWithRegen} from "../beacon/state/utils.js";
import {ApiModules} from "../types.js";
import {assertUniqueItems} from "../utils.js";

function toForkChoiceValidity(status: ExecutionStatus): "valid" | "invalid" | "optimistic" {
  switch (status) {
    case ExecutionStatus.Valid:
      return "valid";
    case ExecutionStatus.Invalid:
      return "invalid";
    case ExecutionStatus.Syncing:
    case ExecutionStatus.PreMerge:
      return "optimistic";
  }
}

function toPayloadStatusName(status: PayloadStatus): "pending" | "empty" | "full" {
  switch (status) {
    case PayloadStatus.PENDING:
      return "pending";
    case PayloadStatus.EMPTY:
      return "empty";
    case PayloadStatus.FULL:
      return "full";
  }
}

export function getDebugApi({
  chain,
  config,
  sync,
}: Pick<ApiModules, "chain" | "config" | "db" | "sync">): ApplicationMethods<routes.debug.Endpoints> {
  return {
    async getDebugChainHeadsV2() {
      // A pending node always has an empty child so it is never a leaf, but `getHeads()` still
      // returns it when none of its children lead to a viable head
      const heads = chain.forkChoice.getHeads().filter((block) => block.payloadStatus !== PayloadStatus.PENDING);
      return {
        data: heads.map((block) => ({
          slot: block.slot,
          root: block.blockRoot,
          executionOptimistic: isOptimisticBlock(block),
          payloadStatus: block.payloadStatus === PayloadStatus.FULL ? "full" : "empty",
        })),
      };
    },

    async getDebugForkChoice() {
      return {
        data: {
          justifiedCheckpoint: chain.forkChoice.getJustifiedCheckpoint(),
          finalizedCheckpoint: chain.forkChoice.getFinalizedCheckpoint(),
          forkChoiceNodes: chain.forkChoice.getAllNodes().map((node) => ({
            slot: node.slot,
            blockRoot: node.blockRoot,
            parentRoot: node.parentRoot,
            justifiedEpoch: node.justifiedEpoch,
            finalizedEpoch: node.finalizedEpoch,
            weight: node.weight,
            validity: toForkChoiceValidity(node.executionStatus),
            executionBlockHash: node.executionPayloadBlockHash ?? ZERO_HASH_HEX,
          })),
        },
      };
    },

    async getDebugForkChoiceV2() {
      const {forkChoice} = chain;
      const nodes = forkChoice.getAllNodes();
      const head = forkChoice.getHead();
      return {
        data: {
          justifiedCheckpoint: forkChoice.getJustifiedCheckpoint(),
          finalizedCheckpoint: forkChoice.getFinalizedCheckpoint(),
          forkChoiceNodes: nodes.map((node) => {
            const parent = node.parent === undefined ? undefined : nodes[node.parent];
            const ptc = forkChoice.getPTCVoteCounts(node.blockRoot);
            return {
              slot: node.slot,
              blockRoot: node.blockRoot,
              payloadStatus: toPayloadStatusName(node.payloadStatus),
              parentRoot:
                node.parentBlockHash !== null && node.payloadStatus !== PayloadStatus.PENDING
                  ? node.blockRoot
                  : node.parentRoot,
              parentPayloadStatus: parent === undefined ? null : toPayloadStatusName(parent.payloadStatus),
              justifiedCheckpoint: {epoch: node.justifiedEpoch, root: fromHex(node.justifiedRoot)},
              finalizedCheckpoint: {epoch: node.finalizedEpoch, root: fromHex(node.finalizedRoot)},
              weight: node.weight,
              validity: toForkChoiceValidity(node.executionStatus),
              executionBlockHash: node.executionPayloadBlockHash ?? ZERO_HASH_HEX,
              payloadAttesterCount: ptc?.attesterCount ?? 0,
              payloadAvailabilityYesCount: ptc?.payloadPresentCount ?? 0,
              payloadDataAvailabilityYesCount: ptc?.dataAvailableCount ?? 0,
              extraData: {
                attestationScore: node.attestationScore,
                executionOptimistic: isOptimisticBlock(node),
                gasLimit:
                  node.payloadStatus === PayloadStatus.FULL && node.executionStatus !== ExecutionStatus.PreMerge
                    ? node.executionPayloadGasLimit
                    : null,
                timestamp: computeTimeAtSlot(config, node.slot, chain.genesisTime),
                stateRoot: node.stateRoot,
                target: node.targetRoot,
                unrealizedJustifiedEpoch: node.unrealizedJustifiedEpoch,
                unrealizedJustifiedRoot: node.unrealizedJustifiedRoot,
                unrealizedFinalizedEpoch: node.unrealizedFinalizedEpoch,
                unrealizedFinalizedRoot: node.unrealizedFinalizedRoot,
              },
            };
          }),
          extraData: {
            head: {blockRoot: head.blockRoot, payloadStatus: toPayloadStatusName(head.payloadStatus)},
            proposerBoostRoot: forkChoice.getProposerBoostRoot(),
            previousProposerBoostRoot: forkChoice.getPreviousProposerBoostRoot(),
            unrealizedJustifiedCheckpoint: forkChoice.getUnrealizedJustifiedCheckpoint(),
            unrealizedFinalizedCheckpoint: forkChoice.getUnrealizedFinalizedCheckpoint(),
          },
        },
      };
    },

    async getProtoArrayNodes() {
      const nodes = chain.forkChoice.getAllNodes().map((node) => ({
        // if node has executionPayloadNumber, it will overwrite the below default
        executionPayloadNumber: 0,
        ...node,
        executionPayloadBlockHash: node.executionPayloadBlockHash ?? "",
        parent: String(node.parent),
        bestChild: String(node.bestChild),
        bestDescendant: String(node.bestDescendant),
      }));
      return {data: nodes};
    },

    async getStateV2({stateId}, context) {
      const {state, executionOptimistic, finalized} = await getStateResponseWithRegen(chain, sync, stateId);
      let slot: number, data: Uint8Array | BeaconState;
      if (state instanceof Uint8Array) {
        slot = getStateSlotFromBytes(state);
        data = state;
      } else {
        slot = state.slot;
        data = context?.returnBytes ? state.serialize() : state.toValue();
      }
      return {
        data,
        meta: {
          version: config.getForkName(slot),
          executionOptimistic,
          finalized,
        },
      };
    },

    async getDebugDataColumnSidecars({blockId, indices}) {
      assertUniqueItems(indices, "Duplicate indices provided");

      const {block, executionOptimistic, finalized} = await getBlockResponse(chain, blockId);
      const fork = config.getForkName(block.message.slot);
      const blockRootHex = toRootHex(sszTypesFor(fork).BeaconBlock.hashTreeRoot(block.message));

      let payloadExecutionOptimistic = executionOptimistic;
      let payloadFinalized = finalized;
      let retained: ProtoBlock | null = null;
      if (isForkPostGloas(fork)) {
        payloadFinalized = finalized && blockRootHex !== chain.forkChoice.getFinalizedCheckpoint().rootHex;
        retained = payloadFinalized
          ? getRetainedCanonicalNode(chain.forkChoice, block.message.slot, blockRootHex)
          : null;
        const fullBlock = payloadFinalized ? null : chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.FULL);
        payloadExecutionOptimistic = payloadFinalized
          ? retained?.payloadStatus === PayloadStatus.FULL && isOptimisticBlock(retained)
          : fullBlock === null || isOptimisticBlock(fullBlock);
      }

      let dataColumnSidecars: DataColumnSidecar[];

      const blobCount = isForkPostDeneb(fork)
        ? getBlobKzgCommitments(fork, block as SignedBeaconBlock<ForkPostDeneb>).length
        : 0;

      if (isForkPostFulu(fork) && blobCount > 0) {
        if (retained?.payloadStatus === PayloadStatus.EMPTY) {
          throw new ApiError(404, `dataColumnSidecars not found for slot=${block.message.slot} root=${blockRootHex}`);
        }
        dataColumnSidecars = await chain.getDataColumnSidecars(block.message.slot, blockRootHex);

        if (dataColumnSidecars.length === 0) {
          throw Error(
            `dataColumnSidecars not found in db for slot=${block.message.slot} root=${blockRootHex} blobs=${blobCount}`
          );
        }
      } else {
        dataColumnSidecars = [];
      }

      return {
        data: (indices
          ? dataColumnSidecars.filter(({index}) => indices.includes(index))
          : dataColumnSidecars) as DataColumnSidecars,
        meta: {executionOptimistic: payloadExecutionOptimistic, finalized: payloadFinalized, version: fork},
      };
    },
  };
}
