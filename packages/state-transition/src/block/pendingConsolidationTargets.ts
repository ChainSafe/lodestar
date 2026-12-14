import {ValidatorIndex} from "@lodestar/types";
import {CachedBeaconStatePostElectra} from "../types.js";

/**
 * Block-scoped targets of `state.pendingConsolidations`, built in one pass on first use.
 * Only valid while no pending consolidation is added or removed. Do not use across blocks/slots.
 */
export class PendingConsolidationTargets {
  private targets: Set<ValidatorIndex> | null = null;

  constructor(private readonly state: CachedBeaconStatePostElectra) {}

  has(validatorIndex: ValidatorIndex): boolean {
    if (this.targets === null) {
      const pendingConsolidations = this.state.pendingConsolidations;
      pendingConsolidations.commit();
      this.targets = new Set();
      for (const pendingConsolidation of pendingConsolidations.getAllReadonlyValues()) {
        this.targets.add(pendingConsolidation.targetIndex);
      }
    }
    return this.targets.has(validatorIndex);
  }
}
