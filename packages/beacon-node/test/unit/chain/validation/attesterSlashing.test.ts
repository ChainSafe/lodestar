import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig as chainConfigDef} from "@lodestar/config/default";
import {BeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {AttesterSlashingErrorCode} from "../../../../src/chain/errors/attesterSlashingError.js";
import {GossipAction} from "../../../../src/chain/errors/gossipValidation.js";
import {
  validateApiAttesterSlashing,
  validateGossipAttesterSlashing,
} from "../../../../src/chain/validation/attesterSlashing.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {expectRejectedWithLodestarError} from "../../../utils/errors.js";
import {generateCachedState} from "../../../utils/state.js";

describe("GossipMessageValidator", () => {
  let chainStub: MockedBeaconChain;
  let opPool: MockedBeaconChain["opPool"];
  const config = createBeaconConfig(chainConfigDef, Buffer.alloc(32, 0xaa));

  beforeEach(() => {
    chainStub = getMockedBeaconChain({config});
    opPool = chainStub.opPool;

    const state = new BeaconStateView(generateCachedState());
    vi.spyOn(chainStub, "getHeadState").mockReturnValue(state);
    vi.spyOn(opPool, "hasSeenAttesterSlashing");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("validate attester slashing", () => {
    it.each([validateGossipAttesterSlashing, validateApiAttesterSlashing])(
      "%p ignores disabled attester slashings before touching the seen cache or verifying signatures",
      async (validate) => {
        const chain = getMockedBeaconChain({
          config: createBeaconConfig({...chainConfigDef, ATTESTER_SLASHINGS_DISABLED_EPOCH: 0}, Buffer.alloc(32, 0xaa)),
        });
        const getForkSeq = vi.spyOn(chain.config, "getForkSeq");
        vi.spyOn(chain.opPool, "hasSeenAttesterSlashing");
        const slashing = ssz.electra.AttesterSlashing.defaultValue();

        await expect(validate(chain, slashing)).rejects.toMatchObject({
          action: GossipAction.IGNORE,
          type: {code: AttesterSlashingErrorCode.DISABLED},
        });
        expect(getForkSeq).toHaveBeenCalledWith(chain.clock.currentSlot);
        expect(chain.opPool.hasSeenAttesterSlashing).not.toHaveBeenCalled();
        expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["gossip", validateGossipAttesterSlashing],
      ["api", validateApiAttesterSlashing],
    ])("should ignore attester slashing with BLS signatures from Izar on - %s", async (_, validate) => {
      const izarForkEpoch = 1;
      const chain = getMockedBeaconChain({
        config: createBeaconConfig(
          {
            ...chainConfigDef,
            ALTAIR_FORK_EPOCH: 0,
            BELLATRIX_FORK_EPOCH: 0,
            CAPELLA_FORK_EPOCH: 0,
            DENEB_FORK_EPOCH: 0,
            ELECTRA_FORK_EPOCH: 0,
            FULU_FORK_EPOCH: 0,
            GLOAS_FORK_EPOCH: 0,
            HEZE_FORK_EPOCH: 0,
            IZAR_FORK_EPOCH: izarForkEpoch,
            ATTESTER_SLASHINGS_DISABLED_EPOCH: 0,
          },
          Buffer.alloc(32, 0xaa)
        ),
      });
      // Opting out of EIP-8560 does not bring them back after the upgrade
      chain.opts.rejectAttesterSlashings = false;
      chain.getHeadState.mockReturnValue(chainStub.getHeadState());
      const currentSlot = vi.spyOn(chain.clock, "currentSlot", "get");
      const slashing = ssz.electra.AttesterSlashing.defaultValue();
      slashing.attestation1.attestingIndices = [0];
      slashing.attestation2.attestingIndices = [0];
      slashing.attestation2.data.slot = BigInt(1);

      currentSlot.mockReturnValue(computeStartSlotAtEpoch(izarForkEpoch) - 1);
      await expect(validate(chain, slashing)).resolves.toHaveLength(2);

      currentSlot.mockReturnValue(computeStartSlotAtEpoch(izarForkEpoch));
      await expect(validate(chain, slashing)).rejects.toMatchObject({
        action: GossipAction.IGNORE,
        type: {code: AttesterSlashingErrorCode.PRE_IZAR},
      });
    });

    it("should return invalid attester slashing - already exisits", async () => {
      const attesterSlashing = ssz.phase0.AttesterSlashing.defaultValue();
      opPool.hasSeenAttesterSlashing.mockReturnValue(true);

      await expectRejectedWithLodestarError(
        validateGossipAttesterSlashing(chainStub, attesterSlashing),
        AttesterSlashingErrorCode.ALREADY_EXISTS
      );
    });

    it("should return invalid attester slashing - invalid", async () => {
      const attesterSlashing = ssz.phase0.AttesterSlashing.defaultValue();

      await expectRejectedWithLodestarError(
        validateGossipAttesterSlashing(chainStub, attesterSlashing),
        AttesterSlashingErrorCode.INVALID
      );
    });

    it("should return valid attester slashing", async () => {
      const attestationData = ssz.phase0.AttestationDataBigint.defaultValue();
      const attesterSlashing: phase0.AttesterSlashing = {
        attestation1: {
          data: attestationData,
          signature: Buffer.alloc(96, 0),
          attestingIndices: [0],
        },
        attestation2: {
          data: {...attestationData, slot: BigInt(1)}, // Make it different so it's slashable
          signature: Buffer.alloc(96, 0),
          attestingIndices: [0],
        },
      };

      await validateGossipAttesterSlashing(chainStub, attesterSlashing);
    });
  });
});
