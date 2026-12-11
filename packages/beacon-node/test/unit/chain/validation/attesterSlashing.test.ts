import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig as chainConfigDef} from "@lodestar/config/default";
import {ForkName} from "@lodestar/params";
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
      "%p ignores an oversized proof from Gloas before touching the seen cache or verifying signatures",
      async (validate) => {
        chainStub.opts.limitAttesterSlashingIndices = true;
        vi.spyOn(chainStub.config, "getForkName").mockReturnValue(ForkName.gloas);
        const slashing = ssz.electra.AttesterSlashing.defaultValue();
        slashing.attestation1.attestingIndices = [0];
        slashing.attestation2.attestingIndices = Array.from({length: 513}, (_, i) => i);

        await expect(validate(chainStub, slashing)).rejects.toMatchObject({
          action: GossipAction.IGNORE,
          type: {code: AttesterSlashingErrorCode.TOO_MANY_INDICES},
        });
        expect(opPool.hasSeenAttesterSlashing).not.toHaveBeenCalled();
        expect(chainStub.bls.verifySignatureSets).not.toHaveBeenCalled();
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
