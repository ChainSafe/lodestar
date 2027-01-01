import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {ChainConfig, createChainForkConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {ForkSeq} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {AttestationService, AttestationServiceOpts} from "../../../src/services/attestation.js";
import {AttDutyAndProof} from "../../../src/services/attestationDuties.js";
import {ChainHeaderTracker} from "../../../src/services/chainHeaderTracker.js";
import {ValidatorEvent, ValidatorEventEmitter} from "../../../src/services/emitter.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH, ZERO_HASH_HEX} from "../../utils/types.js";

vi.mock("../../../src/services/validatorStore.js");
vi.mock("../../../src/services/emitter.js");
vi.mock("../../../src/services/chainHeaderTracker.js");
vi.mock("../../../src/services/syncingStatusTracker.js");

describe("AttestationService", () => {
  const api = getApiClientStub();
  // @ts-expect-error - Mocked class don't need parameters
  const validatorStore = vi.mocked(new ValidatorStore({}, {defaultConfig: {}}));
  const emitter = vi.mocked(new ValidatorEventEmitter());
  // @ts-expect-error - Mocked class don't need parameters
  const chainHeadTracker = vi.mocked(new ChainHeaderTracker());
  // @ts-expect-error - Mocked class don't need parameters
  const syncingStatusTracker = vi.mocked(new SyncingStatusTracker({}, api, new ClockMock(), null));

  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  let controller: AbortController; // To stop clock
  beforeEach(() => {
    controller = new AbortController();
    const secretKeys = Array.from({length: 1}, (_, i) => SecretKey.fromBytes(Buffer.alloc(32, i + 1)));
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());

    vi.spyOn(validatorStore, "votingPubkeys");
    vi.spyOn(validatorStore, "hasVotingPubkey");
    vi.spyOn(validatorStore, "hasSomeValidators");
    vi.spyOn(validatorStore, "signAttestationSelectionProof");
    vi.spyOn(validatorStore, "signAttestation");
    vi.spyOn(validatorStore, "signAggregateAndProof");

    validatorStore.votingPubkeys.mockReturnValue(pubkeys.map(toHexString));
    validatorStore.hasVotingPubkey.mockReturnValue(true);
    validatorStore.hasSomeValidators.mockReturnValue(true);
    validatorStore.signAttestationSelectionProof.mockResolvedValue(ZERO_HASH);
  });
  afterEach(() => {
    controller.abort();
    vi.resetAllMocks();
  });

  const electraConfig: Partial<ChainConfig> = {ELECTRA_FORK_EPOCH: 0};
  const gloasConfig: Partial<ChainConfig> = {GLOAS_FORK_EPOCH: 0};

  const testContexts: [string, AttestationServiceOpts, Partial<ChainConfig>][] = [
    ["With default configuration", {}, {}],
    ["With default configuration post-electra", {}, electraConfig],
    ["With default configuration post-gloas", {}, gloasConfig],
  ];

  for (const [title, opts, chainConfig] of testContexts) {
    describe(title, () => {
      it("Should produce, sign, and publish an attestation + aggregate", async () => {
        const slot = 0;
        const clock = new ClockMock();
        const config = createChainForkConfig({...defaultConfig, ...chainConfig});
        const isPostElectra = config.getForkSeq(slot) >= ForkSeq.electra;
        const isPostGloas = config.getForkSeq(slot) >= ForkSeq.gloas;
        const attestationService = new AttestationService(
          loggerVc,
          api,
          clock,
          validatorStore,
          emitter,
          chainHeadTracker,
          syncingStatusTracker,
          null,
          config,
          opts
        );

        const singleAttestation = isPostElectra
          ? ssz.electra.SingleAttestation.defaultValue()
          : ssz.phase0.Attestation.defaultValue();
        if (isPostGloas) {
          singleAttestation.data.index = 1;
        }
        const aggregatedAttestation = isPostElectra
          ? ssz.electra.Attestation.defaultValue()
          : ssz.phase0.Attestation.defaultValue();
        const aggregateAndProof = isPostElectra
          ? ssz.electra.SignedAggregateAndProof.defaultValue()
          : ssz.phase0.SignedAggregateAndProof.defaultValue();
        const duties: AttDutyAndProof[] = [
          {
            duty: {
              slot,
              committeeIndex: 6,
              committeeLength: 120,
              committeesAtSlot: 120,
              validatorCommitteeIndex: 1,
              validatorIndex: 0,
              pubkey: pubkeys[0],
            },
            selectionProof: ZERO_HASH,
          },
        ];

        // Return empty replies to duties service
        api.beacon.postStateValidators.mockResolvedValue(
          mockApiResponse({data: [], meta: {executionOptimistic: false, finalized: false}})
        );
        api.validator.getAttesterDuties.mockResolvedValue(
          mockApiResponse({data: [], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
        );

        // Mock duties service to return some duties directly
        vi.spyOn(attestationService["dutiesService"], "getDutiesAtSlot").mockImplementation(() => duties);

        // Mock beacon's attestation and aggregates endpoints
        api.validator.produceAttestationData.mockResolvedValue(mockApiResponse({data: singleAttestation.data}));
        api.validator.getAggregatedAttestationV2.mockResolvedValue(
          mockApiResponse({data: aggregatedAttestation, meta: {version: config.getForkName(slot)}})
        );
        api.beacon.submitPoolAttestationsV2.mockResolvedValue(mockApiResponse({}));
        api.validator.publishAggregateAndProofsV2.mockResolvedValue(mockApiResponse({}));

        // Mock signing service
        validatorStore.signAttestation.mockResolvedValue(singleAttestation);
        validatorStore.signAggregateAndProof.mockResolvedValue(aggregateAndProof);

        // Trigger clock onSlot for slot 0
        await clock.tickSlotFns(slot, controller.signal);

        // Must submit the attestation received through produceAttestationData()
        expect(api.beacon.submitPoolAttestationsV2).toHaveBeenCalledOnce();
        expect(api.beacon.submitPoolAttestationsV2).toHaveBeenCalledWith({signedAttestations: [singleAttestation]});

        // Must submit the aggregate received through getAggregatedAttestationV2() then createAndSignAggregateAndProof()
        expect(api.validator.publishAggregateAndProofsV2).toHaveBeenCalledOnce();
        expect(api.validator.publishAggregateAndProofsV2).toHaveBeenCalledWith({
          signedAggregateAndProofs: [aggregateAndProof],
        });

        const expectedIndex = isPostGloas
          ? singleAttestation.data.index
          : isPostElectra
            ? 0
            : duties[0].duty.committeeIndex;

        expect(validatorStore.signAttestation).toHaveBeenCalledWith(
          duties[0].duty,
          expect.objectContaining({index: expectedIndex}),
          computeEpochAtSlot(slot)
        );
      });
    });
  }

  it.each([
    ["block", 12_000],
    ["deadline", 1000],
  ])("Should perform duties fetched after the slot started but before the %s", async (event, slotDurationMs) => {
    const {ValidatorEventEmitter: ActualEventEmitter} = await vi.importActual<
      typeof import("../../../src/services/emitter.js")
    >("../../../src/services/emitter.js");
    const emitter = new ActualEventEmitter();
    const slot = 0;
    const clock = new ClockMock();
    new AttestationService(
      loggerVc,
      api,
      clock,
      validatorStore,
      emitter,
      chainHeadTracker,
      syncingStatusTracker,
      null,
      createChainForkConfig({...defaultConfig, ELECTRA_FORK_EPOCH: 0, SLOT_DURATION_MS: slotDurationMs})
    );
    const duty = {
      slot,
      committeeIndex: 6,
      committeeLength: 120,
      committeesAtSlot: 120,
      validatorCommitteeIndex: 1,
      validatorIndex: 0,
      pubkey: pubkeys[0],
    };
    const singleAttestation = ssz.electra.SingleAttestation.defaultValue();

    validatorStore.getAllLocalIndices.mockReturnValue([duty.validatorIndex]);
    validatorStore.pollValidatorIndices.mockResolvedValue([]);
    validatorStore.isDoppelgangerSafe.mockReturnValue(true);
    validatorStore.signAttestation.mockResolvedValue(singleAttestation);
    api.validator.getAttesterDuties.mockResolvedValue(
      mockApiResponse({data: [duty], meta: {dependentRoot: ZERO_HASH_HEX, executionOptimistic: false}})
    );
    api.validator.prepareBeaconCommitteeSubnet.mockResolvedValue(mockApiResponse({}));
    api.validator.produceAttestationData.mockResolvedValue(mockApiResponse({data: singleAttestation.data}));
    api.beacon.submitPoolAttestationsV2.mockResolvedValue(mockApiResponse({}));

    // At a start of the validator client the tasks of the slot run while the duties are still being fetched
    const slotTask = clock.tickSlotFns(slot, controller.signal);
    await clock.tickEpochFns(0, controller.signal);
    if (event === "block") {
      emitter.emit(ValidatorEvent.chainHead, {
        slot,
        head: ZERO_HASH_HEX,
        previousDutyDependentRoot: ZERO_HASH_HEX,
        currentDutyDependentRoot: ZERO_HASH_HEX,
      });
    }

    await vi.waitFor(() =>
      expect(api.beacon.submitPoolAttestationsV2).toHaveBeenCalledWith({signedAttestations: [singleAttestation]})
    );
    expect(emitter.listenerCount(ValidatorEvent.chainHead)).toBe(0);
    // Do not wait until aggregates are due
    controller.abort();
    await slotTask;
  });
});
