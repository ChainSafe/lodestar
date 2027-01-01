import {routes} from "@lodestar/api";
import {ApplicationMethods} from "@lodestar/api/server";
import {ChainForkConfig} from "@lodestar/config";
import {Repository} from "@lodestar/db";
import {
  BUILDER_INDEX_SELF_BUILD,
  ForkAll,
  ForkPostGloas,
  ForkSeq,
  SLOTS_PER_EPOCH,
  isForkPostGloas,
} from "@lodestar/params";
import {
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  getIndexedAttestation,
  isStatePostCapella,
} from "@lodestar/state-transition";
import {Attestation, BeaconBlock, Epoch, IndexedAttestation, SignedBeaconBlock, ssz} from "@lodestar/types";
import {Checkpoint} from "@lodestar/types/phase0";
import {fromHex, toHex, toRootHex} from "@lodestar/utils";
import {BlockInputSource} from "../../../chain/blocks/blockInput/index.js";
import {PayloadEnvelopeInputSource} from "../../../chain/blocks/payloadEnvelopeInput/index.js";
import {BeaconChain} from "../../../chain/index.js";
import {QueuedStateRegenerator, RegenRequest} from "../../../chain/regen/index.js";
import {IBeaconDb} from "../../../db/interface.js";
import {GossipType} from "../../../network/index.js";
import {getStateSlotFromBytes} from "../../../util/multifork.js";
import {ProfileThread, profileThread, writeHeapSnapshot} from "../../../util/profile.js";
import {envelopeSpamTargets} from "../adversarial.js";
import {getStateResponseWithRegen, loadStateViewIfBytes} from "../beacon/state/utils.js";
import {ApiError} from "../errors.js";
import {ApiModules} from "../types.js";
import {getAttesterSlashingsFromIndexedAttestations} from "./attesterSlashing.js";

/** ADVERSARIAL (devnet test only): true if this node has to reveal the payload of the own block */
function isSelfBuilt({message}: SignedBeaconBlock<ForkAll>): boolean {
  return (
    (message as BeaconBlock<ForkPostGloas>).body.signedExecutionPayloadBid.message.builderIndex ===
    BUILDER_INDEX_SELF_BUILD
  );
}

export function getLodestarApi({
  chain,
  config,
  db,
  network,
  sync,
}: Pick<ApiModules, "chain" | "config" | "db" | "network" | "sync">): ApplicationMethods<routes.lodestar.Endpoints> {
  let writingHeapdump = false;
  let writingProfile = false;
  // profile the whole epoch by default
  const defaultProfileMs = SLOTS_PER_EPOCH * config.SLOT_DURATION_MS;

  return {
    async writeHeapdump({thread = "main", dirpath = "."}) {
      if (writingHeapdump) {
        throw Error("Already writing heapdump");
      }

      try {
        writingHeapdump = true;
        let filepath: string;
        switch (thread) {
          case "network":
            filepath = await network.writeNetworkHeapSnapshot("network_thread", dirpath);
            break;
          case "discv5":
            filepath = await network.writeDiscv5HeapSnapshot("discv5_thread", dirpath);
            break;
          default:
            // main thread
            filepath = await writeHeapSnapshot("main_thread", dirpath);
            break;
        }
        return {data: {filepath}};
      } finally {
        writingHeapdump = false;
      }
    },

    async writeProfile({thread = "network", duration = defaultProfileMs, dirpath = "."}) {
      if (writingProfile) {
        throw Error("Already writing network profile");
      }
      writingProfile = true;

      try {
        let filepath: string;
        switch (thread) {
          case "network":
            filepath = await network.writeNetworkThreadProfile(duration, dirpath);
            break;
          case "discv5":
            filepath = await network.writeDiscv5Profile(duration, dirpath);
            break;
          default:
            // main thread
            filepath = await profileThread(ProfileThread.MAIN, duration, dirpath);
            break;
        }
        return {data: {result: filepath}};
      } finally {
        writingProfile = false;
      }
    },

    async getLatestWeakSubjectivityCheckpointEpoch() {
      const state = chain.getHeadState();
      return {data: state.getLatestWeakSubjectivityCheckpointEpoch()};
    },

    async getSyncChainsDebugState() {
      return {data: sync.getSyncChainsDebugState()};
    },

    async getGossipQueueItems({gossipType}) {
      return {
        data: await network.dumpGossipQueue(gossipType as GossipType),
      };
    },

    async getRegenQueueItems() {
      return {
        data: (chain.regen as QueuedStateRegenerator).jobQueue.getItems().map((item) => ({
          key: item.args[0].key,
          args: regenRequestToJson(config, item.args[0]),
          addedTimeMs: item.addedTimeMs,
        })),
      };
    },

    async getBlockProcessorQueueItems() {
      return {
        // biome-ignore lint/complexity/useLiteralKeys: The `blockProcessor` is a protected attribute
        data: (chain as BeaconChain)["blockProcessor"].jobQueue.getItems().map((item) => {
          const [blockInputs, _payloadEnvelopes, opts] = item.args;
          return {
            blockSlots: blockInputs.map((blockInput) => blockInput.slot),
            jobOpts: opts,
            addedTimeMs: item.addedTimeMs,
          };
        }),
      };
    },

    async getStateCacheItems() {
      return {data: chain.regen.dumpCacheSummary()};
    },

    async getGossipPeerScoreStats() {
      return {
        data: Object.entries(await network.dumpGossipPeerScoreStats()).map(([peerId, stats]) => ({peerId, ...stats})),
      };
    },

    async getLodestarPeerScoreStats() {
      return {data: await network.dumpPeerScoreStats()};
    },

    async runGC() {
      if (!global.gc) throw Error("You must expose GC running the Node.js process with 'node --expose_gc'");
      global.gc();
    },

    async dropStateCache() {
      await chain.regen.dropCache();
    },

    async connectPeer({peerId, multiaddrs}) {
      await network.connectToPeer(peerId, multiaddrs);
    },

    async disconnectPeer({peerId}) {
      await network.disconnectPeer(peerId);
    },

    async addDirectPeer({peer}) {
      const peerId = await network.addDirectPeer(peer);
      if (peerId === null) {
        throw new ApiError(400, `Failed to add direct peer: invalid peer address or ENR "${peer}"`);
      }
      return {data: {peerId}};
    },

    async removeDirectPeer({peerId}) {
      const removed = await network.removeDirectPeer(peerId);
      return {data: {removed}};
    },

    async getDirectPeers() {
      return {data: await network.getDirectPeers()};
    },

    async getPeers({state, direction}) {
      const peers = (await network.dumpPeers()).filter(
        (nodePeer) =>
          (!state || state.length === 0 || state.includes(nodePeer.state)) &&
          (!direction || direction.length === 0 || (nodePeer.direction && direction.includes(nodePeer.direction)))
      );

      return {
        data: peers,
        meta: {count: peers.length},
      };
    },

    async getBlacklistedBlocks() {
      return {
        data: Array.from(chain.blacklistedBlocks.entries()).map(([root, slot]) => ({root, slot})),
      };
    },

    async discv5GetKadValues() {
      return {
        data: await network.dumpDiscv5KadValues(),
      };
    },

    async dumpDbBucketKeys({bucket}) {
      for (const repo of Object.values(db) as IBeaconDb[keyof IBeaconDb][]) {
        // biome-ignore lint/complexity/useLiteralKeys: `bucket` is protected and `bucketId` is private
        if (repo instanceof Repository && (String(repo["bucket"]) === bucket || repo["bucketId"] === bucket)) {
          return {data: stringifyKeys(await repo.keys())};
        }
      }

      throw Error(`Unknown Bucket '${bucket}'`);
    },

    async dumpDbStateIndex() {
      return {data: await db.stateArchive.dumpRootIndexEntries()};
    },

    async getHistoricalSummaries({stateId}) {
      const {state, executionOptimistic, finalized} = await getStateResponseWithRegen(chain, sync, stateId);

      using disposableState = loadStateViewIfBytes(chain, state);
      const stateView = disposableState.state;

      const fork = config.getForkName(stateView.slot);
      if (ForkSeq[fork] < ForkSeq.capella) {
        throw new Error("Historical summaries are not supported before Capella");
      }
      if (!isStatePostCapella(stateView)) {
        throw new Error("Expected Capella state for historical summaries");
      }

      const {gindex} = ssz[fork].BeaconState.getPathInfo(["historicalSummaries"]);
      const proof = stateView.getSingleProof(gindex);

      return {
        data: {
          slot: stateView.slot,
          historicalSummaries: stateView.historicalSummaries,
          proof: proof,
        },
        meta: {executionOptimistic, finalized, version: fork},
      };
    },

    // the optional checkpoint is in root:epoch format
    async getPersistedCheckpointState({checkpointId}) {
      const checkpoint = checkpointId ? getCheckpointFromArg(checkpointId) : undefined;
      const stateBytes = await chain.getPersistedCheckpointState(checkpoint);
      if (stateBytes === null) {
        throw new ApiError(
          404,
          checkpointId ? `Checkpoint state not found for id ${checkpointId}` : "Latest safe checkpoint state not found"
        );
      }

      const slot = getStateSlotFromBytes(stateBytes);
      return {
        data: stateBytes,
        meta: {
          version: config.getForkName(slot),
        },
      };
    },

    async getMonitoredValidatorIndices() {
      return {
        data: chain.validatorMonitor?.getMonitoredValidatorIndices() ?? [],
      };
    },

    async getCustodyInfo() {
      const {custodyColumns, targetCustodyGroupCount} = chain.custodyConfig;

      return {
        data: {
          earliestCustodiedSlot: chain.earliestCustodiedSlot,
          custodyGroupCount: targetCustodyGroupCount,
          custodyColumns,
        },
      };
    },

    async getFastConfirmationInfo() {
      const fcrStore = chain.forkChoice.getFastConfirmationStore();
      const confirmedBlock = chain.forkChoice.getConfirmedBlock();
      const justifiedCheckpoint = chain.forkChoice.getJustifiedCheckpoint();
      const finalizedCheckpoint = chain.forkChoice.getFinalizedCheckpoint();
      const headRoot = chain.forkChoice.getHeadRoot();
      const head = chain.forkChoice.getHead();

      return {
        data: {
          confirmed: {
            root: fromHex(fcrStore.confirmedRoot),
            slot: confirmedBlock?.slot ?? 0,
          },
          head: {
            root: fromHex(headRoot),
            slot: head.slot,
          },
          justifiedCheckpoint,
          finalizedCheckpoint,
          previousEpochObservedJustifiedCheckpoint: fcrStore.previousEpochObservedJustifiedCheckpoint,
          currentEpochObservedJustifiedCheckpoint: fcrStore.currentEpochObservedJustifiedCheckpoint,
          previousEpochGreatestUnrealizedCheckpoint: fcrStore.previousEpochGreatestUnrealizedCheckpoint,
          previousSlotHead: fromHex(fcrStore.previousSlotHead),
          currentSlotHead: fromHex(fcrStore.currentSlotHead),
        },
      };
    },

    async getAttesterSlashingsFromBlocks({signedBlocks}) {
      const attestations = new Map<Epoch, Attestation<ForkAll>[]>();

      for (const block of signedBlocks) {
        const attestationsOfABlock = block.message.body.attestations;
        for (const attestation of attestationsOfABlock) {
          const epoch = computeEpochAtSlot(attestation.data.slot);
          let attestationsPerEpoch = attestations.get(epoch);
          if (!attestationsPerEpoch) {
            attestationsPerEpoch = [];
            attestations.set(epoch, attestationsPerEpoch);
          }
          attestationsPerEpoch.push(attestation);
        }
      }

      const indexedAttestations: IndexedAttestation[] = [];
      // Assume all blocks are from the same fork
      const forkSeq = config.getForkSeq(signedBlocks[0].message.slot);
      if (forkSeq >= ForkSeq.izar) {
        throw new ApiError(400, "Attester slashings are not crafted from Izar blocks");
      }

      for (const [epoch, attestationsPerEpoch] of attestations) {
        const slot = computeStartSlotAtEpoch(epoch);
        const {state} = await getStateResponseWithRegen(chain, sync, slot);
        using disposableState = loadStateViewIfBytes(chain, state);
        const shuffling = disposableState.state.getShufflingAtEpoch(epoch);
        for (const attestation of attestationsPerEpoch) {
          indexedAttestations.push(getIndexedAttestation(shuffling, forkSeq, attestation as Attestation));
        }
      }

      const result = getAttesterSlashingsFromIndexedAttestations(forkSeq, indexedAttestations);

      return {
        data: result,
        meta: {
          version: config.getForkName(signedBlocks[0].message.slot),
        },
      };
    },

    // ADVERSARIAL (devnet test only): proposer equivocation split. Import the self-built (canonical) block
    // locally, gossip it to the majority of peers and the builder block and extra blocks to the disjoint minority.
    async publishBlockEquivocation({selfBuiltBlock, builderBlock, extraBlocks, builderPeersBps, importExtraBlocks}) {
      const seenTimestampSec = Date.now() / 1000;
      const slot = selfBuiltBlock.message.slot;
      const fork = config.getForkName(slot);
      const blockRootHex = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(selfBuiltBlock.message));

      // Prepare the import input for the self-built block and mark its payload envelope as expected, mirroring
      // the gloas branch of publishBlockV2.
      const blockForImport = chain.seenBlockInputCache.getByBlock({
        block: selfBuiltBlock,
        source: BlockInputSource.api,
        seenTimestampSec,
        blockRootHex,
      });
      if (isForkPostGloas(fork)) {
        chain.seenPayloadEnvelopeInputCache.add({
          blockRootHex,
          block: selfBuiltBlock as SignedBeaconBlock<ForkPostGloas>,
          forkName: fork,
          sampledColumns: chain.custodyConfig.sampledColumns,
          custodyColumns: chain.custodyConfig.custodyColumns,
          seenTimestampSec,
          source: PayloadEnvelopeInputSource.api,
        });
      }

      // Split the network: self-built (canonical) to the majority, every other block to its own share of the
      // disjoint minority.
      const siblings = [builderBlock, ...(extraBlocks ?? [])];
      const {majorityPeers, minorityPeers} = await network.publishBeaconBlockPartition(
        selfBuiltBlock,
        siblings,
        builderPeersBps
      );
      // Without enough minority peers no sibling is published
      if (minorityPeers.some((peers) => peers > 0)) {
        const behavior = isSelfBuilt(builderBlock) ? "equivocate.selfBuilt" : "equivocate.blockProposal";
        chain.logger.warn(`ADVERSARIAL: ${behavior}`, {
          slot,
          root: blockRootHex,
          siblingRoots: siblings
            .map(({message}) => toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(message)))
            .join(","),
          majorityPeers,
          minorityPeers: minorityPeers.join(","),
        });
      }

      // Import the self-built block locally so this node follows it and can reveal its payload envelope.
      await chain.processBlock(blockForImport, {}).catch((e) => {
        chain.logger.error("ADVERSARIAL: Failed to import self-built equivocation block", {slot}, e as Error);
      });

      if (importExtraBlocks && isForkPostGloas(fork)) {
        // The payload of a builder block is not revealed by this node, it does not need that block.
        // Import the other blocks after the self-built block so that one keeps the proposer boost. Not awaited to
        // not delay the payload reveal of the self-built block, publishExecutionPayloadEnvelope waits for its block.
        for (const extraBlock of siblings.filter(isSelfBuilt)) {
          const extraBlockRootHex = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(extraBlock.message));
          const extraBlockForImport = chain.seenBlockInputCache.getByBlock({
            block: extraBlock,
            source: BlockInputSource.api,
            seenTimestampSec,
            blockRootHex: extraBlockRootHex,
          });
          chain.seenPayloadEnvelopeInputCache.add({
            blockRootHex: extraBlockRootHex,
            block: extraBlock as SignedBeaconBlock<ForkPostGloas>,
            forkName: fork,
            sampledColumns: chain.custodyConfig.sampledColumns,
            custodyColumns: chain.custodyConfig.custodyColumns,
            seenTimestampSec,
            source: PayloadEnvelopeInputSource.api,
          });
          void chain.processBlock(extraBlockForImport, {}).catch((e) => {
            chain.logger.error(
              "ADVERSARIAL: Failed to import extra equivocation block",
              {slot, blockRoot: extraBlockRootHex},
              e as Error
            );
          });
        }
      }
    },

    // ADVERSARIAL (devnet test only): runtime targets of --adversarial.spam.unknownRootEnvelopes
    async setEnvelopeSpamTargets({peerIds, count}) {
      envelopeSpamTargets.peerIds = peerIds;
      envelopeSpamTargets.count = count;
      // Not an action by itself, so without the prefix that marks one
      chain.logger.info("Set unknown-root envelope spam targets", {
        enabled: chain.opts.adversarialSpamUnknownRootEnvelopes,
        peers: peerIds.join(","),
        count: count ?? chain.opts.adversarialSpamUnknownRootEnvelopesCount,
      });
    },
  };
}

function regenRequestToJson(config: ChainForkConfig, regenRequest: RegenRequest): unknown {
  switch (regenRequest.key) {
    case "getBlockSlotState":
      return {
        root: regenRequest.args[0],
        slot: regenRequest.args[1],
      };

    case "getPreState": {
      const slot = regenRequest.args[0].slot;
      return {
        root: toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(regenRequest.args[0])),
        slot,
      };
    }

    case "getState":
      return {
        root: regenRequest.args[0],
      };
  }
}

const CHECKPOINT_REGEX = /^(?:0x)?([0-9a-f]{64}):([0-9]+)$/;
/**
 * Extract a checkpoint from a string in the format `rootHex:epoch`.
 */
export function getCheckpointFromArg(checkpointStr: string): Checkpoint {
  const match = CHECKPOINT_REGEX.exec(checkpointStr.toLowerCase());
  if (!match) {
    throw new ApiError(400, `Could not parse checkpoint string: ${checkpointStr}`);
  }
  return {root: fromHex(match[1]), epoch: parseInt(match[2])};
}

function stringifyKeys(keys: (Uint8Array | number | string)[]): string[] {
  return keys.map((key) => {
    if (key instanceof Uint8Array) {
      return toHex(key);
    }
    return `${key}`;
  });
}
