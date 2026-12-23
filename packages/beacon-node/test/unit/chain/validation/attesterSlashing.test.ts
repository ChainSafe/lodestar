import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig as chainConfigDef} from "@lodestar/config/default";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {BeaconStateView} from "@lodestar/state-transition";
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
        vi.spyOn(chain.clock, "currentSlotWithGossipDisparity", "get").mockReturnValue(1);
        const getForkSeq = vi.spyOn(chain.config, "getForkSeq");
        vi.spyOn(chain.opPool, "hasSeenAttesterSlashing");
        const slashing = ssz.electra.AttesterSlashing.defaultValue();

        await expect(validate(chain, slashing)).rejects.toMatchObject({
          action: GossipAction.IGNORE,
          type: {code: AttesterSlashingErrorCode.DISABLED},
        });
        expect(getForkSeq).toHaveBeenCalledWith(1);
        expect(chain.opPool.hasSeenAttesterSlashing).not.toHaveBeenCalled();
        expect(chain.bls.verifySignatureSets).not.toHaveBeenCalled();
      }
    );

    it.each([
      {disparitySlot: SLOTS_PER_EPOCH - 1, code: AttesterSlashingErrorCode.ALREADY_EXISTS},
      {disparitySlot: SLOTS_PER_EPOCH, code: AttesterSlashingErrorCode.DISABLED},
    ])(
      "applies the gossip clock disparity at the activation epoch, slot $disparitySlot",
      async ({disparitySlot, code}) => {
        const chain = getMockedBeaconChain({
          config: createBeaconConfig({...chainConfigDef, ATTESTER_SLASHINGS_DISABLED_EPOCH: 1}, Buffer.alloc(32, 0xaa)),
        });
        vi.spyOn(chain.clock, "currentSlotWithGossipDisparity", "get").mockReturnValue(disparitySlot);
        vi.spyOn(chain.opPool, "hasSeenAttesterSlashing").mockReturnValue(true);

        await expectRejectedWithLodestarError(
          validateGossipAttesterSlashing(chain, ssz.electra.AttesterSlashing.defaultValue()),
          code
        );
      }
    );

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
