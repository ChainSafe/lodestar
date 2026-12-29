import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig as chainConfigDef} from "@lodestar/config/default";
import {BeaconStateView, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {phase0, ssz} from "@lodestar/types";
import {GossipAction} from "../../../../src/chain/errors/gossipValidation.js";
import {ProposerSlashingErrorCode} from "../../../../src/chain/errors/proposerSlashingError.js";
import {
  validateApiProposerSlashing,
  validateGossipProposerSlashing,
} from "../../../../src/chain/validation/proposerSlashing.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {expectRejectedWithLodestarError} from "../../../utils/errors.js";
import {generateCachedState} from "../../../utils/state.js";

describe("validate proposer slashing", () => {
  let chainStub: MockedBeaconChain;
  let opPool: MockedBeaconChain["opPool"];
  const config = createBeaconConfig(chainConfigDef, Buffer.alloc(32, 0xaa));

  beforeEach(() => {
    chainStub = getMockedBeaconChain({config});
    opPool = chainStub.opPool;

    const state = new BeaconStateView(generateCachedState());
    vi.spyOn(chainStub, "getHeadState").mockReturnValue(state);
    vi.spyOn(opPool, "hasSeenProposerSlashing");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("should return invalid proposer slashing - existing", async () => {
    const proposerSlashing = ssz.phase0.ProposerSlashing.defaultValue();
    opPool.hasSeenProposerSlashing.mockReturnValue(true);

    await expectRejectedWithLodestarError(
      validateGossipProposerSlashing(chainStub, proposerSlashing),
      ProposerSlashingErrorCode.ALREADY_EXISTS
    );
  });

  it("should return invalid proposer slashing - invalid", async () => {
    const proposerSlashing = ssz.phase0.ProposerSlashing.defaultValue();
    // Make it invalid
    proposerSlashing.signedHeader1.message.slot = BigInt(1);
    proposerSlashing.signedHeader2.message.slot = BigInt(0);

    await expectRejectedWithLodestarError(
      validateGossipProposerSlashing(chainStub, proposerSlashing),
      ProposerSlashingErrorCode.INVALID
    );
  });

  it("should return valid proposer slashing", async () => {
    const signedHeader1 = ssz.phase0.SignedBeaconBlockHeaderBigint.defaultValue();
    const signedHeader2 = ssz.phase0.SignedBeaconBlockHeaderBigint.defaultValue();
    // Make it different, so slashable
    signedHeader2.message.stateRoot = Buffer.alloc(32, 1);

    const proposerSlashing: phase0.ProposerSlashing = {
      signedHeader1: signedHeader1,
      signedHeader2: signedHeader2,
    };

    await validateGossipProposerSlashing(chainStub, proposerSlashing);
  });

  it.each([
    ["gossip", validateGossipProposerSlashing],
    ["api", validateApiProposerSlashing],
  ])("should ignore proposer slashing with BLS signatures from Izar on - %s", async (_, validate) => {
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
        },
        Buffer.alloc(32, 0xaa)
      ),
    });
    chain.getHeadState.mockReturnValue(chainStub.getHeadState());
    const currentSlot = vi.spyOn(chain.clock, "currentSlot", "get");
    const proposerSlashing = ssz.phase0.ProposerSlashing.defaultValue();
    proposerSlashing.signedHeader2.message.stateRoot = Buffer.alloc(32, 1);

    currentSlot.mockReturnValue(computeStartSlotAtEpoch(izarForkEpoch) - 1);
    await expect(validate(chain, proposerSlashing)).resolves.toBeDefined();

    currentSlot.mockReturnValue(computeStartSlotAtEpoch(izarForkEpoch));
    await expect(validate(chain, proposerSlashing)).rejects.toMatchObject({
      action: GossipAction.IGNORE,
      type: {code: ProposerSlashingErrorCode.PRE_IZAR},
    });
  });
});
