import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {createChainForkConfig} from "@lodestar/config";
import {config as mainnetConfig} from "@lodestar/config/default";
import {SecretKey} from "@lodestar/native/blst";
import {ssz} from "@lodestar/types";
import {ChainHeaderTracker} from "../../../src/services/chainHeaderTracker.js";
import {ValidatorEvent, ValidatorEventEmitter} from "../../../src/services/emitter.js";
import {SyncCommitteeService, SyncCommitteeServiceOpts} from "../../../src/services/syncCommittee.js";
import {SyncDutyAndProofs} from "../../../src/services/syncCommitteeDuties.js";
import {SyncingStatusTracker} from "../../../src/services/syncingStatusTracker.js";
import {ValidatorStore} from "../../../src/services/validatorStore.js";
import {getApiClientStub, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {loggerVc} from "../../utils/logger.js";
import {ZERO_HASH} from "../../utils/types.js";

vi.mock("../../../src/services/validatorStore.js");
vi.mock("../../../src/services/emitter.js");
vi.mock("../../../src/services/chainHeaderTracker.js");
vi.mock("../../../src/services/syncingStatusTracker.js");

describe("SyncCommitteeService", () => {
  const api = getApiClientStub();
  // @ts-expect-error - Mocked class don't need parameters
  const validatorStore = vi.mocked(new ValidatorStore({}, {defaultConfig: {}}));
  const emitter = vi.mocked(new ValidatorEventEmitter());
  // @ts-expect-error - Mocked class don't need parameters
  const chainHeaderTracker = vi.mocked(new ChainHeaderTracker());
  // @ts-expect-error - Mocked class don't need parameters
  const syncingStatusTracker = vi.mocked(new SyncingStatusTracker({}, api, new ClockMock(), null));
  let pubkeys: Uint8Array[]; // Initialize pubkeys in before() so bls is already initialized

  const config = createChainForkConfig({
    ...mainnetConfig,
    SLOT_DURATION_MS: 1000,
    ALTAIR_FORK_EPOCH: 0, // Activate Altair immediately
  });

  let controller: AbortController; // To stop clock
  beforeEach(() => {
    controller = new AbortController();
    const secretKeys = Array.from({length: 1}, (_, i) => SecretKey.fromBytes(Buffer.alloc(32, i + 1)));
    pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());

    vi.spyOn(validatorStore, "votingPubkeys");
    vi.spyOn(validatorStore, "hasVotingPubkey");
    vi.spyOn(validatorStore, "hasSomeValidators");
    vi.spyOn(validatorStore, "signAttestationSelectionProof");
    vi.spyOn(validatorStore, "signSyncCommitteeSelectionProof");
    vi.spyOn(validatorStore, "signSyncCommitteeSignature");
    vi.spyOn(validatorStore, "signContributionAndProof");

    vi.spyOn(chainHeaderTracker, "getCurrentChainHead");
    vi.spyOn(chainHeaderTracker, "getCurrentChainHeadData");

    validatorStore.votingPubkeys.mockReturnValue(pubkeys.map(toHexString));
    validatorStore.hasVotingPubkey.mockReturnValue(true);
    validatorStore.hasSomeValidators.mockReturnValue(true);
    validatorStore.signAttestationSelectionProof.mockResolvedValue(ZERO_HASH);
    validatorStore.signSyncCommitteeSelectionProof.mockResolvedValue(ZERO_HASH);
  });
  afterEach(() => {
    controller.abort();
    vi.resetAllMocks();
  });

  const testContexts: [string, SyncCommitteeServiceOpts][] = [["With default configuration", {}]];

  for (const [title, opts] of testContexts) {
    describe(title, () => {
      it("Should produce, sign, and publish a sync committee + contribution", async () => {
        const {ValidatorEventEmitter: ActualEventEmitter} = await vi.importActual<
          typeof import("../../../src/services/emitter.js")
        >("../../../src/services/emitter.js");
        // No block is received, the message is due at the deadline
        const emitter = new ActualEventEmitter();
        const clock = new ClockMock();
        const syncCommitteeService = new SyncCommitteeService(
          config,
          loggerVc,
          api,
          clock,
          validatorStore,
          emitter,
          chainHeaderTracker,
          syncingStatusTracker,
          null,
          opts
        );

        const slot = 0;
        const beaconBlockRoot = Buffer.alloc(32, 0x4d);
        const syncCommitteeSignature = ssz.altair.SyncCommitteeMessage.defaultValue();
        const contribution = ssz.altair.SyncCommitteeContribution.defaultValue();
        const contributionAndProof = ssz.altair.SignedContributionAndProof.defaultValue();
        const duties: SyncDutyAndProofs[] = [
          {
            duty: {
              pubkey: toHexString(pubkeys[0]),
              validatorIndex: 0,
              subnets: [0],
            },
            selectionProofs: [
              {
                selectionProof: ZERO_HASH,
                subcommitteeIndex: 0,
              },
            ],
          },
        ];

        // Return empty replies to duties service
        api.beacon.postStateValidators.mockResolvedValue(
          mockApiResponse({data: [], meta: {executionOptimistic: false, finalized: false}})
        );
        api.validator.getSyncCommitteeDuties.mockResolvedValue(
          mockApiResponse({data: [], meta: {executionOptimistic: false}})
        );

        // Mock duties service to return some duties directly
        vi.spyOn(syncCommitteeService["dutiesService"], "getDutiesAtSlot").mockResolvedValue(duties);

        // Mock beacon's sync committee and contribution routes

        chainHeaderTracker.getCurrentChainHeadData.mockReturnValue({
          root: beaconBlockRoot,
          executionOptimistic: false,
        });
        api.beacon.submitPoolSyncCommitteeSignatures.mockResolvedValue(mockApiResponse({}));
        api.validator.produceSyncCommitteeContribution.mockResolvedValue(mockApiResponse({data: contribution}));
        api.validator.publishContributionAndProofs.mockResolvedValue(mockApiResponse({}));

        // Mock signing service
        validatorStore.signSyncCommitteeSignature.mockResolvedValue(syncCommitteeSignature);
        validatorStore.signContributionAndProof.mockResolvedValue(contributionAndProof);

        // Trigger clock onSlot for slot 0
        await clock.tickSlotFns(slot, controller.signal);

        // Must submit the signature received through signSyncCommitteeSignature()
        expect(api.beacon.submitPoolSyncCommitteeSignatures).toHaveBeenCalledOnce();
        expect(api.beacon.submitPoolSyncCommitteeSignatures).toHaveBeenCalledWith({
          signatures: [syncCommitteeSignature],
        });

        // Must submit the aggregate received through produceSyncCommitteeContribution() then signContributionAndProof()
        expect(api.validator.publishContributionAndProofs).toHaveBeenCalledOnce();
        expect(api.validator.publishContributionAndProofs).toHaveBeenCalledWith({
          contributionAndProofs: [contributionAndProof],
        });
        expect(emitter.listenerCount(ValidatorEvent.chainHead)).toBe(0);
      });

      it("Should perform duties fetched after the slot started", async () => {
        const {ValidatorEventEmitter: ActualEventEmitter} = await vi.importActual<
          typeof import("../../../src/services/emitter.js")
        >("../../../src/services/emitter.js");
        const slot = 0;
        const clock = new ClockMock();
        new SyncCommitteeService(
          config,
          loggerVc,
          api,
          clock,
          validatorStore,
          new ActualEventEmitter(),
          chainHeaderTracker,
          syncingStatusTracker,
          null,
          opts
        );
        const syncCommitteeSignature = ssz.altair.SyncCommitteeMessage.defaultValue();

        validatorStore.getAllLocalIndices.mockReturnValue([0]);
        validatorStore.pollValidatorIndices.mockResolvedValue([]);
        validatorStore.hasValidatorIndex.mockReturnValue(true);
        validatorStore.signSyncCommitteeSignature.mockResolvedValue(syncCommitteeSignature);
        api.validator.getSyncCommitteeDuties.mockResolvedValue(
          mockApiResponse({
            data: [{pubkey: pubkeys[0], validatorIndex: 0, validatorSyncCommitteeIndices: [0]}],
            meta: {executionOptimistic: false},
          })
        );
        api.validator.prepareSyncCommitteeSubnets.mockResolvedValue(mockApiResponse({}));
        chainHeaderTracker.getCurrentChainHeadData.mockReturnValue({root: ZERO_HASH, executionOptimistic: false});
        api.beacon.submitPoolSyncCommitteeSignatures.mockResolvedValue(mockApiResponse({}));

        // At a start of the validator client the tasks of the slot run while the duties are still being fetched
        const slotTask = clock.tickSlotFns(slot, controller.signal);
        await clock.tickEpochFns(0, controller.signal);
        await slotTask;

        expect(api.beacon.submitPoolSyncCommitteeSignatures).toHaveBeenCalledWith({
          signatures: [syncCommitteeSignature],
        });
      });

      it("Should not participate in sync committees while the node is optimistic", async () => {
        const clock = new ClockMock();
        const syncCommitteeService = new SyncCommitteeService(
          config,
          loggerVc,
          api,
          clock,
          validatorStore,
          emitter,
          chainHeaderTracker,
          syncingStatusTracker,
          null,
          opts
        );

        const beaconBlockRoot = Buffer.alloc(32, 0x4d);
        const duties: SyncDutyAndProofs[] = [
          {
            duty: {
              pubkey: toHexString(pubkeys[0]),
              validatorIndex: 0,
              subnets: [0],
            },
            selectionProofs: [{selectionProof: ZERO_HASH, subcommitteeIndex: 0}],
          },
        ];

        vi.spyOn(syncCommitteeService["dutiesService"], "getDutiesAtSlot").mockResolvedValue(duties);
        chainHeaderTracker.getCurrentChainHead.mockReturnValue(beaconBlockRoot);

        // Spec: an optimistic validator MUST NOT participate in sync committees
        // https://github.com/ethereum/consensus-specs/blob/v1.6.1/sync/optimistic.md#participating-in-sync-committees
        syncingStatusTracker.isNodeOptimistic.mockReturnValue(true);

        await clock.tickSlotFns(0, controller.signal);

        // Duties lookup signs selection proofs, so it must not happen while the node is optimistic.
        expect(syncCommitteeService["dutiesService"].getDutiesAtSlot).not.toHaveBeenCalled();
        expect(validatorStore.signSyncCommitteeSelectionProof).not.toHaveBeenCalled();
        // Neither the sync committee message nor the contribution should be signed or published.
        expect(validatorStore.signSyncCommitteeSignature).not.toHaveBeenCalled();
        expect(api.beacon.submitPoolSyncCommitteeSignatures).not.toHaveBeenCalled();
        expect(api.validator.produceSyncCommitteeContribution).not.toHaveBeenCalled();
        expect(api.validator.publishContributionAndProofs).not.toHaveBeenCalled();
      });

      it("Should not participate in sync committees when the head becomes optimistic after waiting for the block", async () => {
        const clock = new ClockMock();
        const syncCommitteeService = new SyncCommitteeService(
          config,
          loggerVc,
          api,
          clock,
          validatorStore,
          emitter,
          chainHeaderTracker,
          syncingStatusTracker,
          null,
          opts
        );

        const beaconBlockRoot = Buffer.alloc(32, 0x4d);
        const duties: SyncDutyAndProofs[] = [
          {
            duty: {
              pubkey: toHexString(pubkeys[0]),
              validatorIndex: 0,
              subnets: [0],
            },
            selectionProofs: [{selectionProof: ZERO_HASH, subcommitteeIndex: 0}],
          },
        ];

        syncingStatusTracker.isNodeOptimistic.mockReturnValue(false);
        vi.spyOn(syncCommitteeService["dutiesService"], "getDutiesAtSlot").mockResolvedValue(duties);
        chainHeaderTracker.getCurrentChainHeadData.mockReturnValue({
          root: beaconBlockRoot,
          executionOptimistic: true,
        });

        await clock.tickSlotFns(0, controller.signal);

        expect(syncCommitteeService["dutiesService"].getDutiesAtSlot).toHaveBeenCalledOnce();
        // The already-fetched duties may include selection proofs, but the optimistic head must not be signed.
        expect(validatorStore.signSyncCommitteeSignature).not.toHaveBeenCalled();
        expect(api.beacon.submitPoolSyncCommitteeSignatures).not.toHaveBeenCalled();
        expect(api.validator.produceSyncCommitteeContribution).not.toHaveBeenCalled();
        expect(api.validator.publishContributionAndProofs).not.toHaveBeenCalled();
      });

      it("Should sign contributions for the validated root when the current head becomes optimistic before aggregation", async () => {
        const clock = new ClockMock();
        const syncCommitteeService = new SyncCommitteeService(
          config,
          loggerVc,
          api,
          clock,
          validatorStore,
          emitter,
          chainHeaderTracker,
          syncingStatusTracker,
          null,
          opts
        );

        const slot = 0;
        const beaconBlockRoot = Buffer.alloc(32, 0x4d);
        const optimisticBlockRoot = Buffer.alloc(32, 0x4e);
        const syncCommitteeSignature = ssz.altair.SyncCommitteeMessage.defaultValue();
        const contribution = ssz.altair.SyncCommitteeContribution.defaultValue();
        const contributionAndProof = ssz.altair.SignedContributionAndProof.defaultValue();
        const duties: SyncDutyAndProofs[] = [
          {
            duty: {
              pubkey: toHexString(pubkeys[0]),
              validatorIndex: 0,
              subnets: [0],
            },
            selectionProofs: [{selectionProof: ZERO_HASH, subcommitteeIndex: 0}],
          },
        ];

        syncingStatusTracker.isNodeOptimistic.mockReturnValue(false);
        vi.spyOn(syncCommitteeService["dutiesService"], "getDutiesAtSlot").mockResolvedValue(duties);
        chainHeaderTracker.getCurrentChainHeadData
          .mockReturnValueOnce({
            root: beaconBlockRoot,
            executionOptimistic: false,
          })
          .mockReturnValue({
            root: optimisticBlockRoot,
            executionOptimistic: true,
          });
        api.beacon.submitPoolSyncCommitteeSignatures.mockResolvedValue(mockApiResponse({}));
        api.validator.produceSyncCommitteeContribution.mockResolvedValue(mockApiResponse({data: contribution}));
        api.validator.publishContributionAndProofs.mockResolvedValue(mockApiResponse({}));
        validatorStore.signSyncCommitteeSignature.mockResolvedValue(syncCommitteeSignature);
        validatorStore.signContributionAndProof.mockResolvedValue(contributionAndProof);

        await clock.tickSlotFns(slot, controller.signal);

        expect(validatorStore.signSyncCommitteeSignature).toHaveBeenCalledOnce();
        expect(api.beacon.submitPoolSyncCommitteeSignatures).toHaveBeenCalledOnce();
        expect(chainHeaderTracker.getCurrentChainHeadData).toHaveBeenCalledOnce();
        expect(api.validator.produceSyncCommitteeContribution).toHaveBeenCalledOnce();
        expect(api.validator.produceSyncCommitteeContribution).toHaveBeenCalledWith({
          slot,
          subcommitteeIndex: 0,
          beaconBlockRoot,
        });
        expect(validatorStore.signContributionAndProof).toHaveBeenCalledOnce();
        expect(api.validator.publishContributionAndProofs).toHaveBeenCalledOnce();
        expect(api.validator.publishContributionAndProofs).toHaveBeenCalledWith({
          contributionAndProofs: [contributionAndProof],
        });
      });
    });
  }
});
