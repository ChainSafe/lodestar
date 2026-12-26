import {beforeEach, describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {ssz} from "@lodestar/types";
import {getBeaconPoolApi} from "../../../../../../src/api/impl/beacon/pool/index.js";
import {validateApiAttesterSlashing} from "../../../../../../src/chain/validation/attesterSlashing.js";
import {validateApiProposerSlashing} from "../../../../../../src/chain/validation/proposerSlashing.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";

vi.mock("../../../../../../src/chain/validation/attesterSlashing.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../../../../src/chain/validation/attesterSlashing.js")>()),
  validateApiAttesterSlashing: vi.fn(),
}));
vi.mock("../../../../../../src/chain/validation/proposerSlashing.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../../../../src/chain/validation/proposerSlashing.js")>()),
  validateApiProposerSlashing: vi.fn(),
}));

describe("api - beacon - pool - slashings", () => {
  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconPoolApi>;

  beforeEach(() => {
    modules = getApiTestModules();
    modules.chain.opPool.insertAttesterSlashing = vi.fn();
    modules.chain.opPool.insertProposerSlashing = vi.fn();
    modules.forkChoice.onAttesterSlashing = vi.fn();
    modules.network.publishAttesterSlashing = vi.fn().mockResolvedValue(1);
    modules.network.publishProposerSlashing = vi.fn().mockResolvedValue(1);
    vi.mocked(validateApiAttesterSlashing).mockResolvedValue({
      domains: [Buffer.alloc(32), Buffer.alloc(32)],
      xmssPubkeys: null,
    });
    vi.mocked(validateApiProposerSlashing).mockResolvedValue({domains: [Buffer.alloc(32)], xmssPubkeys: null});
    api = getBeaconPoolApi(modules);
  });

  it("applies a submitted attester slashing to fork choice and emits it", async () => {
    const attesterSlashing = ssz.phase0.AttesterSlashing.defaultValue();
    const onAttesterSlashing = vi.fn();
    modules.chain.emitter.on(routes.events.EventType.attesterSlashing, onAttesterSlashing);

    await api.submitPoolAttesterSlashingsV2({attesterSlashing});

    expect(modules.forkChoice.onAttesterSlashing).toHaveBeenCalledExactlyOnceWith(attesterSlashing);
    expect(onAttesterSlashing).toHaveBeenCalledExactlyOnceWith(attesterSlashing);
  });

  it("emits a submitted proposer slashing", async () => {
    const proposerSlashing = ssz.phase0.ProposerSlashing.defaultValue();
    const onProposerSlashing = vi.fn();
    modules.chain.emitter.on(routes.events.EventType.proposerSlashing, onProposerSlashing);

    await api.submitPoolProposerSlashings({proposerSlashing});

    expect(onProposerSlashing).toHaveBeenCalledExactlyOnceWith(proposerSlashing);
  });
});
