import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {AttesterSlashing, ssz} from "@lodestar/types";
import {getBeaconPoolApi} from "../../../../../../src/api/impl/beacon/pool/index.js";
import {ClockStopped} from "../../../../../mocks/clock.js";
import {getApiTestModules} from "../../../../../utils/api.js";

describe("api - beacon - pool - get slashings across the izar fork", () => {
  const config = createBeaconConfig(
    {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      HEZE_FORK_EPOCH: 0,
      IZAR_FORK_EPOCH: 1,
    },
    Buffer.alloc(32)
  );
  const blsAttesterSlashing = ssz.gloas.AttesterSlashing.defaultValue();
  const izarAttesterSlashing = ssz.izar.AttesterSlashing.defaultValue();
  const blsProposerSlashing = ssz.phase0.ProposerSlashing.defaultValue();
  const izarProposerSlashing = ssz.izar.ProposerSlashing.defaultValue();

  function getApi(slot: number, attesterSlashings: unknown[], proposerSlashings: unknown[]) {
    const modules = getApiTestModules({config});
    Object.defineProperty(modules.chain, "clock", {value: new ClockStopped(slot)});
    modules.chain.opPool.getAllAttesterSlashings = vi.fn().mockReturnValue(attesterSlashings as AttesterSlashing[]);
    modules.chain.opPool.getAllProposerSlashings = vi.fn().mockReturnValue(proposerSlashings);
    return getBeaconPoolApi(modules);
  }

  it("returns slashings with BLS signatures before the fork", async () => {
    const api = getApi(SLOTS_PER_EPOCH - 1, [blsAttesterSlashing], [blsProposerSlashing]);

    expect(await api.getPoolAttesterSlashingsV2()).toEqual({
      data: [blsAttesterSlashing],
      meta: {version: ForkName.heze},
    });
    expect(await api.getPoolProposerSlashings()).toEqual({data: [blsProposerSlashing]});
  });

  it("returns only slashings with XMSS signatures after the fork", async () => {
    const api = getApi(
      SLOTS_PER_EPOCH,
      [blsAttesterSlashing, izarAttesterSlashing],
      [blsProposerSlashing, izarProposerSlashing]
    );

    expect(await api.getPoolAttesterSlashingsV2()).toEqual({
      data: [izarAttesterSlashing],
      meta: {version: ForkName.izar},
    });
    expect(await api.getPoolProposerSlashings()).toEqual({data: [izarProposerSlashing]});
  });
});
