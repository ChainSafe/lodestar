import fs from "node:fs";
import path from "node:path";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig} from "@lodestar/config";
import {ForkSeq} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, fulu, phase0, ssz} from "@lodestar/types";
import {Logger, toHex} from "@lodestar/utils";
import {FAR_FUTURE_EPOCH} from "../constants/index.js";
import {serializeCgc} from "../util/metadata.js";
import {getCurrentAndNextForkBoundary} from "./forks.js";
import {NetworkConfig} from "./networkConfig.js";

export enum ENRKey {
  tcp = "tcp",
  quic = "quic",
  eth2 = "eth2",
  attnets = "attnets",
  syncnets = "syncnets",
  cgc = "cgc",
  nfd = "nfd",
}
export enum SubnetType {
  attnets = "attnets",
  syncnets = "syncnets",
}

export type MetadataOpts = {
  metadata?: fulu.Metadata;
  /**
   * File to persist `seqNumber` to. Must only be set if the node id persists across restarts: peers that remember
   * the metadata of a node id reject a lower `seqNumber` from it.
   */
  metadataFile?: string;
};

export type MetadataModules = {
  networkConfig: NetworkConfig;
  logger: Logger;
  /** Sets an ENR key, or deletes it if `value` is null */
  onSetValue: (key: string, value: Uint8Array | null) => void;
};

/**
 * Implementation of Ethereum Consensus p2p MetaData.
 * For the spec that this code is based on, see:
 * https://github.com/ethereum/consensus-specs/blob/v1.1.10/specs/phase0/p2p-interface.md#metadata
 */
export class MetadataController {
  private onSetValue: (key: string, value: Uint8Array | null) => void;
  private networkConfig: NetworkConfig;
  private logger: Logger;
  private metadata: fulu.Metadata;
  private readonly metadataFile: string | undefined;

  constructor(opts: MetadataOpts, modules: MetadataModules) {
    this.networkConfig = modules.networkConfig;
    this.logger = modules.logger;
    this.onSetValue = modules.onSetValue;
    this.metadataFile = opts.metadataFile;
    this.metadata = opts.metadata ?? {
      ...ssz.fulu.Metadata.defaultValue(),
      custodyGroupCount: modules.networkConfig.custodyConfig.targetCustodyGroupCount,
    };

    const persistedSeqNumber = this.readPersistedSeqNumber();
    if (persistedSeqNumber !== null) {
      // attnets and syncnets start empty, which is a change from the metadata peers last saw
      this.metadata.seqNumber = persistedSeqNumber + 1n;
      this.logger.debug("Loaded persisted metadata seqNumber", {persistedSeqNumber});
    }
    this.persistSeqNumber();
  }

  upstreamValues(currentEpoch: Epoch): void {
    // updateEth2Field() MUST be called with clock epoch
    this.updateEth2Field(currentEpoch);

    this.onSetValue(ENRKey.attnets, ssz.phase0.AttestationSubnets.serialize(this.metadata.attnets));

    this.updateSyncnetsField(currentEpoch);

    // Set CGC regardless of fork. It may be useful to clients before Fulu, and will be ignored otherwise.
    this.onSetValue(ENRKey.cgc, serializeCgc(this.metadata.custodyGroupCount));
  }

  get seqNumber(): bigint {
    return this.metadata.seqNumber;
  }

  get syncnets(): BitArray {
    return this.metadata.syncnets;
  }

  set syncnets(syncnets: BitArray) {
    this.onSetValue(ENRKey.syncnets, ssz.altair.SyncSubnets.serialize(syncnets));
    this.incrementSeqNumber();
    this.metadata.syncnets = syncnets;
  }

  get attnets(): BitArray {
    return this.metadata.attnets;
  }

  set attnets(attnets: BitArray) {
    this.onSetValue(ENRKey.attnets, ssz.phase0.AttestationSubnets.serialize(attnets));
    this.incrementSeqNumber();
    this.metadata.attnets = attnets;
  }

  get custodyGroupCount(): number {
    return this.metadata.custodyGroupCount;
  }

  set custodyGroupCount(custodyGroupCount: number) {
    if (custodyGroupCount === this.metadata.custodyGroupCount) {
      return;
    }
    this.onSetValue(ENRKey.cgc, serializeCgc(custodyGroupCount));
    this.logger.debug("Updated cgc field in ENR", {custodyGroupCount});
    this.incrementSeqNumber();
    this.metadata.custodyGroupCount = custodyGroupCount;
  }

  /** Consumers that need the phase0.Metadata type can just ignore the .syncnets property */
  get json(): fulu.Metadata {
    return this.metadata;
  }

  /**
   * Only persist syncnets if altair fork is already activated. If currentFork is altair but head is phase0
   * adding syncnets to the ENR is not a problem, we will just have a useless field for a few hours.
   *
   * MUST be called with the clock epoch on start and on the Izar fork transition
   */
  updateSyncnetsField(epoch: Epoch): void {
    const forkSeq = this.networkConfig.config.getForkSeq(computeStartSlotAtEpoch(epoch));
    if (forkSeq >= ForkSeq.izar) {
      // [Modified in PQ:EIP8390] sync committees are removed and with them the syncnets field
      this.onSetValue(ENRKey.syncnets, null);
    } else if (forkSeq >= ForkSeq.altair) {
      this.onSetValue(ENRKey.syncnets, ssz.altair.SyncSubnets.serialize(this.metadata.syncnets));
    }
  }

  /**
   * From spec:
   *   fork_digest is compute_fork_digest(current_fork_version, genesis_validators_root) where
   *   - current_fork_version is the fork version at the node's current epoch defined by the wall-clock time (not
   *     necessarily the epoch to which the node is sync)
   *   - genesis_validators_root is the static Root found in state.genesis_validators_root
   *   - epoch of fork boundary is used to get blob parameters of current Blob Parameter Only (BPO) fork
   *
   * 1. MUST be called on start to populate ENR
   * 2. Network MUST call this method on fork transition.
   *    Current Clock implementation ensures no race conditions, epoch is correct if re-fetched
   */
  updateEth2Field(epoch: Epoch): phase0.ENRForkID {
    const config = this.networkConfig.config;
    const enrForkId = getENRForkID(config, epoch);
    const {forkDigest, nextForkVersion, nextForkEpoch} = enrForkId;
    this.onSetValue(ENRKey.eth2, ssz.phase0.ENRForkID.serialize(enrForkId));
    this.logger.debug("Updated eth2 field in ENR", {
      forkDigest: toHex(forkDigest),
      nextForkVersion: toHex(nextForkVersion),
      nextForkEpoch,
    });

    const nextForkDigest =
      nextForkEpoch !== FAR_FUTURE_EPOCH
        ? config.forkBoundary2ForkDigest(config.getForkBoundaryAtEpoch(nextForkEpoch))
        : ssz.ForkDigest.defaultValue();
    this.onSetValue(ENRKey.nfd, nextForkDigest);
    this.logger.debug("Updated nfd field in ENR", {nextForkDigest: toHex(nextForkDigest)});

    return enrForkId;
  }

  private incrementSeqNumber(): void {
    this.metadata.seqNumber++;
    this.persistSeqNumber();
  }

  private readPersistedSeqNumber(): bigint | null {
    if (this.metadataFile === undefined) {
      return null;
    }

    try {
      const persisted = JSON.parse(fs.readFileSync(this.metadataFile, "utf8")) as {nodeId: string; seqNumber: string};
      // A seqNumber persisted for another node id says nothing about what peers know of this one
      return persisted.nodeId === toHex(this.networkConfig.nodeId) ? BigInt(persisted.seqNumber) : null;
    } catch (e) {
      if ((e as {code?: string}).code !== "ENOENT") {
        this.logger.warn("Unable to read persisted metadata seqNumber", {file: this.metadataFile}, e as Error);
      }
      return null;
    }
  }

  private persistSeqNumber(): void {
    if (this.metadataFile === undefined) {
      return;
    }

    try {
      const tmpFile = `${this.metadataFile}.tmp`;
      const fd = fs.openSync(tmpFile, "w");
      try {
        fs.writeSync(
          fd,
          JSON.stringify({nodeId: toHex(this.networkConfig.nodeId), seqNumber: this.metadata.seqNumber.toString()})
        );
        fs.fdatasyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpFile, this.metadataFile);
      const dirFd = fs.openSync(path.dirname(this.metadataFile), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch (e) {
      this.logger.warn("Unable to persist metadata seqNumber", {file: this.metadataFile}, e as Error);
    }
  }
}

export function getENRForkID(config: BeaconConfig, clockEpoch: Epoch): phase0.ENRForkID {
  const {currentBoundary, nextBoundary} = getCurrentAndNextForkBoundary(config, clockEpoch);

  return {
    // Current fork digest
    forkDigest: config.forkBoundary2ForkDigest(currentBoundary),
    // Next planned fork version
    nextForkVersion: nextBoundary
      ? config.forks[nextBoundary.fork].version
      : config.forks[currentBoundary.fork].version,
    // Next fork epoch
    nextForkEpoch: nextBoundary ? nextBoundary.epoch : FAR_FUTURE_EPOCH,
  };
}
