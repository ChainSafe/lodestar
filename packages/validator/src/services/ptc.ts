import {ApiClient, routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {isForkPostGloas} from "@lodestar/params";
import {IClock, computeEpochAtSlot, computeStartSlotAtEpoch, isIzarUpgradeEpoch} from "@lodestar/state-transition";
import {Slot, gloas} from "@lodestar/types";
import {AdversarialActiveSlots, isAdversarialSlot, prettyBytes, sleep, toRootHex} from "@lodestar/utils";
import {Metrics} from "../metrics.js";
import {PubkeyHex} from "../types.js";
import {LoggerVc} from "../util/index.js";
import {ChainHeaderTracker} from "./chainHeaderTracker.js";
import {ExecutionPayloadAvailableEventData, ValidatorEvent, ValidatorEventEmitter} from "./emitter.js";
import {PtcDutiesService} from "./ptcDuties.js";
import {SyncingStatusTracker} from "./syncingStatusTracker.js";
import {ValidatorStore} from "./validatorStore.js";

/**
 * Service that sets up and handles validator Payload Timeliness Committee duties.
 */
export type PtcServiceOpts = {
  /** ADVERSARIAL (devnet test only): slots in which the adversarial behaviors are active, all if undefined */
  adversarialActiveSlots?: AdversarialActiveSlots;
  /** ADVERSARIAL (devnet test only): attest at the PTC deadline instead of as soon as the payload is available */
  adversarialPtcAttestAtDeadline?: boolean;
  /** ADVERSARIAL (devnet test only): vote the opposite of what was observed, or do not vote at all */
  adversarialPtcVote?: "flip" | "silent";
};

export class PtcService {
  private readonly dutiesService: PtcDutiesService;

  constructor(
    private readonly config: ChainForkConfig,
    private readonly logger: LoggerVc,
    private readonly api: ApiClient,
    private readonly clock: IClock,
    private readonly validatorStore: ValidatorStore,
    private readonly emitter: ValidatorEventEmitter,
    private readonly chainHeadTracker: ChainHeaderTracker,
    syncingStatusTracker: SyncingStatusTracker,
    private readonly metrics: Metrics | null,
    private readonly opts: PtcServiceOpts = {}
  ) {
    this.dutiesService = new PtcDutiesService(
      config,
      logger,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      metrics
    );

    clock.runEverySlot(this.runPtcTasks);
  }

  removeDutiesForKey(pubkey: PubkeyHex): void {
    this.dutiesService.removeDutiesForKey(pubkey);
  }

  private runPtcTasks = async (slot: Slot, signal: AbortSignal): Promise<void> => {
    const fork = this.config.getForkName(slot);
    if (!isForkPostGloas(fork)) {
      return;
    }

    let duties = this.dutiesService.getDutiesAtSlot(slot);
    // Duties of the first Gloas epoch can't be polled ahead of the fork, at its first slot they are still being polled
    const isFirstGloasSlot = slot === computeStartSlotAtEpoch(this.config.GLOAS_FORK_EPOCH);
    // Duties of the Izar upgrade epoch are polled once it starts and change with the last block before it
    const isIzarUpgradeEpochSlot = isIzarUpgradeEpoch(this.config, computeEpochAtSlot(slot));
    if (duties.length === 0 && !isFirstGloasSlot && !isIzarUpgradeEpochSlot) {
      return;
    }

    const payloadAttestationDueMs = this.config.getPayloadAttestationDueMs(fork);
    // Submit as soon as the canonical head block's payload is available, or at the deadline
    const payloadAvailable = new AbortController();
    // ADVERSARIAL (devnet test only): time in the slot at which an honest node would have attested before the deadline
    let honestAttestMs: number | null = null;
    try {
      if (this.opts.adversarialPtcAttestAtDeadline && isAdversarialSlot(this.opts.adversarialActiveSlots, slot)) {
        void this.waitForCanonicalPayload(slot, payloadAvailable.signal).then(() => {
          honestAttestMs = this.clock.msFromSlot(slot);
        });
        await sleep(payloadAttestationDueMs - this.clock.msFromSlot(slot), signal);
      } else {
        await Promise.race([
          sleep(payloadAttestationDueMs - this.clock.msFromSlot(slot), signal),
          this.waitForCanonicalPayload(slot, payloadAvailable.signal),
        ]);
      }
    } finally {
      payloadAvailable.abort();
    }

    if (isFirstGloasSlot || isIzarUpgradeEpochSlot) {
      duties = this.dutiesService.getDutiesAtSlot(slot);
      if (duties.length === 0) {
        return;
      }
    }

    this.metrics?.ptcStepCallProducePayloadAttestation.observe(
      this.clock.secFromSlot(slot) - payloadAttestationDueMs / 1000
    );

    try {
      // No canonical block at slot resolves to `undefined`
      const payloadAttestationData = (await this.api.validator.producePayloadAttestationData({slot})).value();
      // If no beacon block was seen for the assigned slot, do not submit a payload attestation
      if (!payloadAttestationData) {
        this.logger.debug("Skipping payload attestation, no beacon block seen for slot", {slot});
        return;
      }

      // ADVERSARIAL (devnet test only): the honest vote is replaced before it is signed, a key never signs both
      const voteMode = isAdversarialSlot(this.opts.adversarialActiveSlots, slot)
        ? this.opts.adversarialPtcVote
        : undefined;
      const {payloadPresent, blobDataAvailable} = payloadAttestationData;
      if (voteMode === "flip") {
        payloadAttestationData.payloadPresent = !payloadPresent;
        payloadAttestationData.blobDataAvailable = !blobDataAvailable;
      }
      const votes =
        voteMode === "silent"
          ? duties.length
          : await this.signAndPublishPayloadAttestations(slot, payloadAttestationData, duties);
      if (voteMode !== undefined && votes > 0) {
        this.logger.warn("ADVERSARIAL: ptc.vote", {
          slot,
          root: toRootHex(payloadAttestationData.beaconBlockRoot),
          mode: voteMode,
          votes,
          observedPayloadPresent: payloadPresent,
          observedBlobDataAvailable: blobDataAvailable,
        });
      }

      if (honestAttestMs !== null && voteMode !== "silent") {
        this.logger.warn("ADVERSARIAL: ptc.attestAtDeadline", {
          slot,
          root: toRootHex(payloadAttestationData.beaconBlockRoot),
          honestAttestMs,
          payloadAttestationDueMs,
        });
      }
    } catch (e) {
      this.logger.error("Error on PTC routine", {slot}, e as Error);
    }
  };

  /**
   * Resolve when the payload for the canonical head block at `slot` is available
   */
  private waitForCanonicalPayload(slot: Slot, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const onPayloadAvailable = (payload: ExecutionPayloadAvailableEventData): void => {
        const head = this.chainHeadTracker.getCurrentChainHead(slot);
        if (payload.slot === slot && head !== null && payload.blockRoot === toRootHex(head)) {
          this.emitter.off(ValidatorEvent.executionPayloadAvailable, onPayloadAvailable);
          resolve();
        }
      };
      signal.addEventListener(
        "abort",
        () => this.emitter.off(ValidatorEvent.executionPayloadAvailable, onPayloadAvailable),
        {once: true}
      );
      this.emitter.on(ValidatorEvent.executionPayloadAvailable, onPayloadAvailable);
    });
  }

  /** Returns the number of published votes */
  private async signAndPublishPayloadAttestations(
    slot: Slot,
    payloadAttestationData: gloas.PayloadAttestationData,
    duties: routes.validator.PtcDuty[]
  ): Promise<number> {
    const payloadAttestationMessages: gloas.PayloadAttestationMessage[] = [];
    const beaconBlockRootHex = toRootHex(payloadAttestationData.beaconBlockRoot);

    await Promise.all(
      duties.map(async (duty) => {
        const logCtxValidator = {slot, validatorIndex: duty.validatorIndex, beaconBlockRoot: beaconBlockRootHex};
        try {
          payloadAttestationMessages.push(
            await this.validatorStore.signPayloadAttestation(
              duty,
              payloadAttestationData,
              this.clock.getCurrentSlot(),
              this.logger
            )
          );
          this.logger.debug("Signed payload attestation message", logCtxValidator);
        } catch (e) {
          this.metrics?.ptcError.inc({error: "sign"});
          this.logger.error("Error signing payload attestation message", logCtxValidator, e as Error);
        }
      })
    );

    this.metrics?.ptcStepCallPublishPayloadAttestation.observe(
      this.clock.secFromSlot(slot) - this.config.getPayloadAttestationDueMs(this.config.getForkName(slot)) / 1000
    );

    if (payloadAttestationMessages.length > 0) {
      try {
        (await this.api.beacon.submitPayloadAttestationMessages({payloadAttestationMessages})).assertOk();
        this.logger.info("Published payload attestation messages", {
          slot,
          beaconBlockRoot: prettyBytes(beaconBlockRootHex),
          payloadPresent: payloadAttestationData.payloadPresent,
          blobDataAvailable: payloadAttestationData.blobDataAvailable,
          count: payloadAttestationMessages.length,
        });
        this.metrics?.publishedPayloadAttestations.inc(payloadAttestationMessages.length);
        return payloadAttestationMessages.length;
      } catch (e) {
        this.metrics?.ptcError.inc({error: "publish"});
        this.logger.error("Error publishing payload attestation messages", {slot}, e as Error);
      }
    }
    return 0;
  }
}
