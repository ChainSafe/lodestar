import {ApiClient, routes} from "@lodestar/api";
import {ApiError} from "@lodestar/api/server";
import {ChainForkConfig} from "@lodestar/config";
import {IClock, computeEpochAtSlot, isIzarUpgradeEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {HeadEvent} from "./headTracker.js";

type EpochProposers = {
  /** Dependent root the duties were fetched for, they are fetched again if a head reports another one */
  dependentRoot: RootHex;
  bySlot: Map<Slot, routes.validator.ProposerDuty>;
};

/**
 * Resolves the proposer of a slot from the proposer duties of the beacon node.
 *
 * The duties of the current and next epoch are fetched in the background, once per epoch and whenever
 * a head reports another dependent root for them. Resolving a proposer only reads the cached duties,
 * requests of proposers never wait on the beacon node.
 */
export class ProposerDutiesTracker {
  private readonly proposersByEpoch = new Map<Epoch, EpochProposers>();
  /** Epochs whose duties are being fetched */
  private readonly fetchingEpochs = new Set<Epoch>();

  constructor(
    private readonly config: ChainForkConfig,
    private readonly api: ApiClient,
    private readonly clock: IClock,
    private readonly logger: Logger
  ) {}

  /** Fetches the duties of the epoch and the one after it if they are not cached, to be called once the epoch started */
  async prefetch(epoch: Epoch): Promise<void> {
    await Promise.all(
      [epoch, epoch + 1]
        .filter((fetchEpoch) => !this.proposersByEpoch.has(fetchEpoch))
        .map((fetchEpoch) => this.fetchProposers(fetchEpoch))
    );
  }

  /**
   * Returns null for slots outside of the current and next epoch.
   * Throws a 503 if the duties of the epoch are not cached, e.g. while the beacon node is unavailable.
   * The caller did nothing wrong and an internal error would be logged with a stack trace for every request.
   */
  getProposer(slot: Slot): routes.validator.ProposerDuty | null {
    const epoch = computeEpochAtSlot(slot);
    const currentEpoch = this.clock.getCurrentEpoch();
    if (epoch < currentEpoch || epoch > currentEpoch + 1) {
      return null;
    }

    const proposers = this.proposersByEpoch.get(epoch);
    if (proposers === undefined) {
      throw new ApiError(503, `Proposer duties of epoch ${epoch} are not available`);
    }
    return proposers.bySlot.get(slot) ?? null;
  }

  /**
   * Fetches the duties of an epoch again if the head reports another dependent root than the cached one,
   * e.g. after a reorg, or if they are not cached because an earlier fetch failed.
   */
  onHead({slot, block, currentEpochDependentRoot, nextEpochDependentRoot}: HeadEvent["data"]): void {
    const epoch = computeEpochAtSlot(slot);
    // The Izar upgrade redraws the proposers of its epoch, which the last block before it decides
    this.fetchIfChanged(
      epoch,
      isIzarUpgradeEpoch(this.config, epoch) ? nextEpochDependentRoot : currentEpochDependentRoot
    );
    this.fetchIfChanged(epoch + 1, isIzarUpgradeEpoch(this.config, epoch + 1) ? block : nextEpochDependentRoot);
  }

  private fetchIfChanged(epoch: Epoch, dependentRoot: RootHex): void {
    // The duties of an epoch that ended are not needed anymore
    if (epoch < this.clock.getCurrentEpoch()) {
      return;
    }
    if (this.proposersByEpoch.get(epoch)?.dependentRoot !== dependentRoot) {
      void this.fetchProposers(epoch);
    }
  }

  /** Does not throw, duties already cached are kept if the fetch fails and the next head triggers another attempt */
  private async fetchProposers(epoch: Epoch): Promise<void> {
    if (this.fetchingEpochs.has(epoch)) {
      return;
    }
    this.fetchingEpochs.add(epoch);

    try {
      const res = await this.api.validator.getProposerDutiesV2({epoch});
      this.proposersByEpoch.set(epoch, {
        dependentRoot: res.meta().dependentRoot,
        bySlot: new Map(res.value().map((duty) => [duty.slot, duty])),
      });

      const currentEpoch = this.clock.getCurrentEpoch();
      for (const cachedEpoch of this.proposersByEpoch.keys()) {
        if (cachedEpoch < currentEpoch) {
          this.proposersByEpoch.delete(cachedEpoch);
        }
      }
    } catch (e) {
      this.logger.warn("Failed to fetch proposer duties", {epoch}, e as Error);
    } finally {
      this.fetchingEpochs.delete(epoch);
    }
  }
}
