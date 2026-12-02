import {ApiClient, HttpStatusCode, routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {ForkName, isForkPostElectra, isForkPostGloas} from "@lodestar/params";
import {IClock, computeEpochAtSlot} from "@lodestar/state-transition";
import {SignedAggregateAndProof, SingleAttestation, Slot, phase0, pq, ssz} from "@lodestar/types";
import {prettyBytes, sleep, toRootHex} from "@lodestar/utils";
import {Metrics} from "../metrics.js";
import {PubkeyHex} from "../types.js";
import {LoggerVc} from "../util/index.js";
import {AttDutyAndProof, AttestationDutiesService} from "./attestationDuties.js";
import {ChainHeaderTracker} from "./chainHeaderTracker.js";
import {ValidatorEventEmitter} from "./emitter.js";
import {SyncingStatusTracker} from "./syncingStatusTracker.js";
import {groupAttDutiesByCommitteeIndex} from "./utils.js";
import {ValidatorStore} from "./validatorStore.js";

export type AttestationServiceOpts = {
  afterBlockDelaySlotFraction?: number;
  distributedAggregationSelection?: boolean;
};

/**
 * Previously, submitting attestations too early may cause some attestations missed (because some clients may not queue attestations, and
 * sent peers are few) so it was configured as 1/6. See https://github.com/ChainSafe/lodestar/issues/3943
 *
 * As of Nov 2022, it's proved that submitting attestations asap is better as it avoids busy time of node at around 1/3 of slot (and could be
 * because sent peers are better than before). See https://github.com/ChainSafe/lodestar/issues/4600#issuecomment-1321546586
 */
const DEFAULT_AFTER_BLOCK_DELAY_SLOT_FRACTION = 0;

/**
 * Service that sets up and handles validator attester duties.
 */
export class AttestationService {
  private readonly dutiesService: AttestationDutiesService;

  constructor(
    private readonly logger: LoggerVc,
    private readonly api: ApiClient,
    private readonly clock: IClock,
    private readonly validatorStore: ValidatorStore,
    private readonly emitter: ValidatorEventEmitter,
    chainHeadTracker: ChainHeaderTracker,
    syncingStatusTracker: SyncingStatusTracker,
    private readonly metrics: Metrics | null,
    private readonly config: ChainForkConfig,
    private readonly opts?: AttestationServiceOpts
  ) {
    this.dutiesService = new AttestationDutiesService(
      logger,
      api,
      clock,
      validatorStore,
      chainHeadTracker,
      syncingStatusTracker,
      metrics,
      {
        distributedAggregationSelection: opts?.distributedAggregationSelection,
      }
    );

    // At most every slot, check existing duties from AttestationDutiesService and run tasks
    clock.runEverySlot(this.runAttestationTasks);
  }

  removeDutiesForKey(pubkey: PubkeyHex): void {
    this.dutiesService.removeDutiesForKey(pubkey);
  }

  private runAttestationTasks = async (slot: Slot, signal: AbortSignal): Promise<void> => {
    // Fetch info first so a potential delay is absorbed by the sleep() below
    const duties = this.dutiesService.getDutiesAtSlot(slot);
    if (duties.length === 0) {
      return;
    }
    const fork = this.config.getForkName(slot);

    // A validator should create and broadcast the attestation to the associated attestation subnet when either
    // (a) the validator has received a valid block from the expected block proposer for the assigned slot or
    // (b) ATTESTATION_DUE_BPS of the slot has transpired -- whichever comes first.
    const attestationDueMs = this.config.getAttestationDueMs(fork);
    await Promise.race([
      sleep(attestationDueMs - this.clock.msFromSlot(slot), signal),
      this.emitter.waitForBlockSlot(slot),
    ]);
    this.metrics?.attesterStepCallProduceAttestation.observe(this.clock.secFromSlot(slot) - attestationDueMs / 1000);

    // Beacon node's endpoint produceAttestationData return data is not dependent on committeeIndex.
    // Produce a single attestation for all committees and submit unaggregated attestations in one go.
    try {
      // Produce a single attestation for all committees, and clone mutate before signing
      const attestationNoCommittee = await this.produceAttestation(0, slot);

      // Step 1. Mutate, and sign `Attestation` for each validator. Then publish all `Attestations` in one go
      await this.signAndPublishAttestations(fork, slot, attestationNoCommittee, duties);

      if (fork === ForkName.pq) {
        await this.produceAndPublishStaggeredAggregates(fork, slot, attestationNoCommittee, duties, signal);
        return;
      }

      // Step 2. after all attestations are submitted, make an aggregate.
      // First, wait until the `aggregation_production_instant` (AGGREGATE_DUE_BPS of the way through the slot)
      const aggregateDueMs = this.config.getAggregateDueMs(fork);
      await sleep(aggregateDueMs - this.clock.msFromSlot(slot), signal);
      this.metrics?.attesterStepCallProduceAggregate.observe(this.clock.secFromSlot(slot) - aggregateDueMs / 1000);

      const dutiesByCommitteeIndex = groupAttDutiesByCommitteeIndex(duties);

      // Then download, sign and publish a `SignedAggregateAndProof` for each
      // validator that is elected to aggregate for this `slot` and `committeeIndex`.
      await Promise.all(
        Array.from(dutiesByCommitteeIndex.entries()).map(([index, dutiesSameCommittee]) => {
          const attestationData: phase0.AttestationData = {
            ...attestationNoCommittee,
            // After Gloas, preserve index returned by beacon node (payload status signal)
            index: isForkPostGloas(fork) ? attestationNoCommittee.index : isForkPostElectra(fork) ? 0 : index,
          };
          return this.produceAndPublishAggregates(fork, attestationData, index, dutiesSameCommittee);
        })
      );
    } catch (e) {
      this.logger.error("Error on attestation routine", {slot}, e as Error);
    }
  };

  /**
   * Performs the first step of the attesting process: downloading one `Attestation` object.
   * Beacon node's endpoint produceAttestationData return data is not dependent on committeeIndex.
   * For a validator client with many validators this allows to do a single call for all committees
   * in a slot, saving resources in both the vc and beacon node
   */
  private async produceAttestation(committeeIndex: number, slot: Slot): Promise<phase0.AttestationData> {
    // Produce one attestation data per slot and committeeIndex
    return (await this.api.validator.produceAttestationData({committeeIndex, slot})).value();
  }

  /**
   * Only one `Attestation` is downloaded from the BN. It is then signed by each
   * validator and the list of individually-signed `Attestation` objects is returned to the BN.
   */
  private async signAndPublishAttestations(
    fork: ForkName,
    slot: Slot,
    attestationNoCommittee: phase0.AttestationData,
    duties: AttDutyAndProof[]
  ): Promise<void> {
    const unpublished: SingleAttestation[] = [];
    const headRootHex = toRootHex(attestationNoCommittee.beaconBlockRoot);
    const currentEpoch = computeEpochAtSlot(slot);
    let isPublishing = false;
    let waitedAfterBlock = false;
    let published = 0;

    const publishSigned = async (): Promise<void> => {
      if (isPublishing || unpublished.length === 0) return;
      isPublishing = true;

      if (!waitedAfterBlock) {
        waitedAfterBlock = true;
        // signAndPublishAttestations() may be called before the ATTESTATION_DUE_BPS cutoff time if the block was received early.
        // If we produced the block or we got the block sooner than our peers, our attestations can be dropped because
        // they reach our peers before the block. To prevent that, we wait 2 extra seconds AFTER block arrival, but
        // never beyond the ATTESTATION_DUE_BPS cutoff time.
        // https://github.com/status-im/nimbus-eth2/blob/7b64c1dce4392731a4a59ee3a36caef2e0a8357a/beacon_chain/validators/validator_duties.nim#L1123
        const attestationDueMs = this.config.getAttestationDueMs(fork);
        const msToCutoffTime = attestationDueMs - this.clock.msFromSlot(slot);
        // submitting attestations asap to avoid busy time at around ATTESTATION_DUE_BPS of slot
        const afterBlockDelayMs =
          this.clock.getSlotDurationMs(slot) *
          (this.opts?.afterBlockDelaySlotFraction ?? DEFAULT_AFTER_BLOCK_DELAY_SLOT_FRACTION);
        await sleep(Math.min(msToCutoffTime, afterBlockDelayMs));

        this.metrics?.attesterStepCallPublishAttestation.observe(
          this.clock.secFromSlot(slot) - attestationDueMs / 1000
        );
      }

      // Signatures that finish while a request is in flight go out in the next one
      while (unpublished.length > 0) {
        const signedAttestations = unpublished.splice(0);
        try {
          (await this.api.beacon.submitPoolAttestationsV2({signedAttestations})).assertOk();
          published += signedAttestations.length;
          this.metrics?.publishedAttestations.inc(signedAttestations.length);
        } catch (e) {
          // Note: metric counts only 1 since we don't know how many signedAttestations are invalid
          this.metrics?.attestaterError.inc({error: "publish"});
          this.logger.error("Error publishing attestations", {slot}, e as Error);
        }
      }
      isPublishing = false;
    };

    await Promise.all(
      duties.map(async ({duty}) => {
        const index = isForkPostGloas(fork)
          ? attestationNoCommittee.index
          : isForkPostElectra(fork)
            ? 0
            : duty.committeeIndex;
        const attestationData: phase0.AttestationData = {...attestationNoCommittee, index};
        const logCtxValidator = {slot, index, head: headRootHex, validatorIndex: duty.validatorIndex};

        try {
          unpublished.push(await this.validatorStore.signAttestation(duty, attestationData, currentEpoch));
          this.logger.debug("Signed attestation", logCtxValidator);
        } catch (e) {
          this.metrics?.attestaterError.inc({error: "sign"});
          this.logger.error("Error signing attestation", logCtxValidator, e as Error);
          return;
        }

        // A leanXMSS signature takes a variable share of a second on one thread, so the last of a slot's
        // signatures is ready long after the first. Publish each when it is signed instead of with the last.
        if (fork === ForkName.pq) await publishSigned();
      })
    );

    await publishSigned();

    if (published > 0) {
      this.logger.info("Published attestations", {slot, head: prettyBytes(headRootHex), count: published});
    }
  }

  /**
   * From pq the aggregators of a committee take turns, each publishing when the aggregate of its
   * position in the aggregation committee is due. Of this client's aggregators of a committee
   * only the first aggregates: its aggregate is the first a proposer can include.
   *
   * https://github.com/ethereum/consensus-specs/blob/4595f0fc9be7e3611f0187a2ff5fee00e120f751/specs/_features/pq/validator.md#broadcast-aggregate
   */
  private async produceAndPublishStaggeredAggregates(
    fork: ForkName,
    slot: Slot,
    attestation: phase0.AttestationData,
    duties: AttDutyAndProof[],
    signal: AbortSignal
  ): Promise<void> {
    await Promise.all(
      Array.from(groupAttDutiesByCommitteeIndex(duties).entries()).map(async ([index, dutiesSameCommittee]) => {
        let first: AttDutyAndProof | null = null;
        for (const dutyAndProof of dutiesSameCommittee) {
          if (dutyAndProof.selectionProof === null) continue;
          if (first === null || dutyAndProof.duty.aggregatorPosition < first.duty.aggregatorPosition) {
            first = dutyAndProof;
          }
        }
        if (first === null) return;

        const aggregateDueMs = this.config.getAggregateDueMs(fork, first.duty.aggregatorPosition);
        await sleep(aggregateDueMs - this.clock.msFromSlot(slot), signal);
        this.metrics?.attesterStepCallProduceAggregate.observe(this.clock.secFromSlot(slot) - aggregateDueMs / 1000);
        await this.produceAndPublishAggregates(fork, attestation, index, [first], aggregateDueMs);
      })
    );
  }

  /**
   * Performs the second step of the attesting process: downloading an aggregated `Attestation`,
   * converting it into a `SignedAggregateAndProof` and returning it to the BN.
   *
   * https://github.com/ethereum/eth2.0-specs/blob/v0.12.1/specs/phase0/validator.md#broadcast-aggregate
   *
   * Only one aggregated `Attestation` is downloaded from the BN. It is then signed
   * by each validator and the list of individually-signed `SignedAggregateAndProof` objects is
   * returned to the BN.
   */
  private async produceAndPublishAggregates(
    fork: ForkName,
    attestation: phase0.AttestationData,
    committeeIndex: number,
    duties: AttDutyAndProof[],
    aggregateDueMs = this.config.getAggregateDueMs(fork)
  ): Promise<void> {
    const logCtx = {slot: attestation.slot, index: committeeIndex};

    // No validator is aggregator, skip
    if (duties.every(({selectionProof}) => selectionProof === null)) {
      return;
    }

    this.logger.verbose("Aggregating attestations", logCtx);
    const res = await this.api.validator.getAggregatedAttestationV2({
      attestationDataRoot: ssz.phase0.AttestationData.hashTreeRoot(attestation),
      slot: attestation.slot,
      committeeIndex,
    });
    // From pq the beacon node has none for an aggregator whose attesters are all in an aggregate
    // it has seen
    if (fork === ForkName.pq && res.status === HttpStatusCode.NOT_FOUND) {
      this.logger.debug("No aggregate to publish", {...logCtx, reason: res.error()?.message});
      return;
    }
    const aggregate = res.value();
    const participants = ("proof" in aggregate ? aggregate.aggregate : aggregate).aggregationBits.getTrueBitIndexes()
      .length;
    this.metrics?.numParticipantsInAggregate.observe(participants);

    if ("proof" in aggregate) {
      await this.signAndPublishPqAggregates(aggregate, duties, {...logCtx, participants}, aggregateDueMs);
      return;
    }

    const signedAggregateAndProofs: SignedAggregateAndProof[] = [];

    await Promise.all(
      duties.map(async ({duty, selectionProof}) => {
        const logCtxValidator = {...logCtx, validatorIndex: duty.validatorIndex};
        try {
          // Produce signed aggregates only for validators that are subscribed aggregators.
          if (selectionProof !== null) {
            signedAggregateAndProofs.push(
              await this.validatorStore.signAggregateAndProof(duty, selectionProof, aggregate)
            );
            this.logger.debug("Signed aggregateAndProofs", logCtxValidator);
          }
        } catch (e) {
          this.logger.error("Error signing aggregateAndProofs", logCtxValidator, e as Error);
        }
      })
    );

    this.metrics?.attesterStepCallPublishAggregate.observe(
      this.clock.secFromSlot(attestation.slot) - aggregateDueMs / 1000
    );

    if (signedAggregateAndProofs.length > 0) {
      try {
        (
          await this.api.validator.publishAggregateAndProofsV2({
            signedAggregateAndProofs: signedAggregateAndProofs as routes.validator.SignedAggregateAndProofList,
          })
        ).assertOk();
        this.logger.info("Published aggregateAndProofs", {
          ...logCtx,
          participants,
          count: signedAggregateAndProofs.length,
        });
        this.metrics?.publishedAggregates.inc(signedAggregateAndProofs.length);
      } catch (e) {
        this.logger.error("Error publishing aggregateAndProofs", logCtx, e as Error);
      }
    }
  }

  /**
   * From pq an aggregator signs a header committing to the chunks of the proof, and the beacon
   * node gets the proof along with it to disseminate in chunks over waggle.
   */
  private async signAndPublishPqAggregates(
    aggregate: pq.AggregatedAttestation,
    duties: AttDutyAndProof[],
    logCtx: {slot: Slot; index: number; participants: number},
    aggregateDueMs: number
  ): Promise<void> {
    const signedPqAggregates: pq.SignedPqAggregate[] = [];

    await Promise.all(
      duties.map(async ({duty, selectionProof}) => {
        const logCtxValidator = {...logCtx, validatorIndex: duty.validatorIndex};
        try {
          if (selectionProof !== null) {
            const signedAggregateHeader = await this.validatorStore.signPqAggregateHeader(duty, aggregate);
            signedPqAggregates.push({signedAggregateHeader, proof: aggregate.proof});
            this.logger.debug("Signed aggregate header", logCtxValidator);
          }
        } catch (e) {
          this.logger.error("Error signing aggregate header", logCtxValidator, e as Error);
        }
      })
    );

    this.metrics?.attesterStepCallPublishAggregate.observe(this.clock.secFromSlot(logCtx.slot) - aggregateDueMs / 1000);

    if (signedPqAggregates.length > 0) {
      try {
        (await this.api.validator.publishPqAggregates({signedPqAggregates})).assertOk();
        this.logger.info("Published aggregate headers", {...logCtx, count: signedPqAggregates.length});
        this.metrics?.publishedAggregates.inc(signedPqAggregates.length);
      } catch (e) {
        this.logger.error("Error publishing aggregate headers", logCtx, e as Error);
      }
    }
  }
}
