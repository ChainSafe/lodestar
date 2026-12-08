import {routes} from "@lodestar/api";
import {ApplicationMethods} from "@lodestar/api/server";
import {
  ForkBls,
  ForkName,
  ForkPostElectra,
  ForkPreElectra,
  SYNC_COMMITTEE_SUBNET_SIZE,
  isForkPostElectra,
  isForkPostGloas,
} from "@lodestar/params";
import {computeEpochAtSlot, getGloasMessageTypes, isStatePostAltair} from "@lodestar/state-transition";
import {
  AttesterSlashing,
  Epoch,
  SingleAttestation,
  gloas,
  isElectraAttestation,
  pq,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  AttestationError,
  AttestationErrorCode,
  GossipAction,
  PayloadAttestationError,
  PayloadAttestationErrorCode,
  SyncCommitteeError,
  SyncCommitteeErrorCode,
} from "../../../../chain/errors/index.js";
import {addPqSingleAttestation, isPqSingleAttestation} from "../../../../chain/pq/index.js";
import {validateApiAttesterSlashing} from "../../../../chain/validation/attesterSlashing.js";
import {validateApiBlsToExecutionChange} from "../../../../chain/validation/blsToExecutionChange.js";
import {toElectraSingleAttestation, validateApiAttestation} from "../../../../chain/validation/index.js";
import {validateApiPayloadAttestationMessage} from "../../../../chain/validation/payloadAttestationMessage.js";
import {validateApiProposerSlashing} from "../../../../chain/validation/proposerSlashing.js";
import {validateApiSyncCommittee} from "../../../../chain/validation/syncCommittee.js";
import {validateApiVoluntaryExit} from "../../../../chain/validation/voluntaryExit.js";
import {OpSource} from "../../../../chain/validatorMonitor.js";
import {validateGossipFnRetryUnknownRoot} from "../../../../network/processor/gossipHandlers.js";
import {ApiError, FailureList, IndexedError} from "../../errors.js";
import {ApiModules} from "../../types.js";

export function getBeaconPoolApi({
  chain,
  logger,
  metrics,
  network,
}: Pick<ApiModules, "chain" | "logger" | "metrics" | "network">): ApplicationMethods<routes.beacon.pool.Endpoints> {
  return {
    async getPoolAttestationsV2({slot, committeeIndex}) {
      // Already filtered by slot
      let attestations = [...chain.aggregatedAttestationPool.getAll(slot), ...chain.attestationPool.getAll(slot)];
      const fork = chain.config.getForkName(slot ?? attestations[0]?.data.slot ?? chain.clock.currentSlot);
      const isPostElectra = isForkPostElectra(fork);

      attestations = attestations.filter((attestation) =>
        isPostElectra ? isElectraAttestation(attestation) : !isElectraAttestation(attestation)
      );

      if (committeeIndex !== undefined) {
        attestations = attestations.filter((attestation) =>
          isElectraAttestation(attestation)
            ? attestation.committeeBits.get(committeeIndex)
            : committeeIndex === attestation.data.index
        );
      }

      return {data: attestations, meta: {version: fork}};
    },

    async getPoolPayloadAttestations({slot}) {
      const fork = chain.config.getForkName(slot ?? chain.clock.currentSlot);
      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `Payload attestation pool is not supported before Gloas fork=${fork}`);
      }

      return {data: chain.payloadAttestationPool.getAll(slot), meta: {version: fork}};
    },

    async getPoolAttesterSlashingsV2() {
      const fork = chain.config.getForkName(chain.clock.currentSlot);
      // Slashings of different forks never share a pool: the cast picks the list type of the fork
      const data = chain.opPool.getAllAttesterSlashings() as AttesterSlashing<ForkBls>[];
      return {data, meta: {version: fork}};
    },

    async getPoolProposerSlashings() {
      return {data: chain.opPool.getAllProposerSlashings()};
    },

    async getPoolVoluntaryExits() {
      return {data: chain.opPool.getAllVoluntaryExits()};
    },

    async getPoolBLSToExecutionChanges() {
      return {data: chain.opPool.getAllBlsToExecutionChanges().map(({data}) => data)};
    },

    async submitPoolAttestationsV2({signedAttestations}) {
      const fork = chain.config.getForkName(chain.clock.currentSlot);
      const seenTimestampSec = Date.now() / 1000;
      const failures: FailureList = [];
      // api attestation has high priority, we allow them to be added to pool even when it's late
      // this is to prevent "No aggregated attestation for slot" issue
      // see https://github.com/ChainSafe/lodestar/issues/7548
      const priority = true;

      await Promise.all(
        signedAttestations.map(async (attestation, i) => {
          try {
            const validateFn = () => validateApiAttestation(fork, chain, {attestation, serializedData: null});
            const {slot, beaconBlockRoot} = attestation.data;
            // when a validator is configured with multiple beacon node urls, this attestation data may come from another beacon node
            // and the block hasn't been in our forkchoice since we haven't seen / processing that block
            // see https://github.com/ChainSafe/lodestar/issues/5098
            const {indexedAttestation, subnet, attDataRootHex, committeeIndex, validatorCommitteeIndex, committeeSize} =
              await validateGossipFnRetryUnknownRoot(validateFn, network, chain, slot, beaconBlockRoot);

            try {
              // `is_aggregator` only covers aggregating what we receive on the subnet via gossip, not what
              // a validator client hands us directly, see https://github.com/ChainSafe/lodestar/issues/7548
              const insertOutcome = isPqSingleAttestation(attestation)
                ? addPqSingleAttestation(
                    chain.config,
                    chain.pqAttestationPool,
                    attestation,
                    attDataRootHex,
                    validatorCommitteeIndex,
                    committeeSize
                  )
                : chain.attestationPool.add(
                    committeeIndex,
                    attestation,
                    attDataRootHex,
                    validatorCommitteeIndex,
                    committeeSize,
                    priority
                  );
              metrics?.opPool.attestationPool.apiInsertOutcome.inc({insertOutcome});
            } catch (e) {
              // The pool is a local optimization, failing to insert must not stop us from publishing a
              // validated attestation, which the route requires us to do. Same handling as the gossip path
              logger.debug("Error adding unaggregated attestation to pool", {subnet}, e as Error);
            }

            // Collected only for vote slots that an upcoming block of a connected validator can include
            if (isForkPostElectra(fork) && chain.proposerTracker.shouldCollect(slot)) {
              try {
                const insertOutcome = chain.singleAttestationPool.add(
                  attestation as SingleAttestation<ForkPostElectra>,
                  attDataRootHex,
                  validatorCommitteeIndex,
                  committeeSize
                );
                metrics?.opPool.singleAttestationPool.apiInsertOutcome.inc({insertOutcome});
              } catch (e) {
                logger.debug(
                  "Error adding single attestation to pool",
                  {
                    slot,
                    committeeIndex,
                    validatorCommitteeIndex,
                    validatorIndex: (attestation as SingleAttestation<ForkPostElectra>).attesterIndex,
                    subnet,
                    attDataRoot: attDataRootHex,
                  },
                  e as Error
                );
              }
            }

            if (isForkPostElectra(fork)) {
              chain.emitter.emit(
                routes.events.EventType.singleAttestation,
                attestation as SingleAttestation<ForkPostElectra>
              );
            } else {
              chain.emitter.emit(routes.events.EventType.attestation, attestation as SingleAttestation<ForkPreElectra>);
              chain.emitter.emit(
                routes.events.EventType.singleAttestation,
                toElectraSingleAttestation(
                  attestation as SingleAttestation<ForkPreElectra>,
                  indexedAttestation.attestingIndices[0]
                )
              );
            }

            const voteObserver =
              isForkPostElectra(fork) && chain.attestationTelemetry !== null
                ? chain.attestationTelemetry.votePublication(
                    slot,
                    chain.config.forkBoundary2ForkDigestHex(
                      chain.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot))
                    ),
                    () => {
                      const single = attestation as SingleAttestation<ForkPostElectra>;
                      return {
                        kind: "single_attestation",
                        value: single,
                        signedVoteRoot: isPqSingleAttestation(single)
                          ? ssz.pq.SingleAttestation.hashTreeRoot(single)
                          : ssz.electra.SingleAttestation.hashTreeRoot(single),
                      };
                    },
                    subnet
                  )
                : undefined;
            const sentPeers = await network.publishBeaconAttestation(attestation, subnet, voteObserver);
            chain.validatorMonitor?.onPoolSubmitUnaggregatedAttestation(
              seenTimestampSec,
              indexedAttestation,
              subnet,
              sentPeers
            );
          } catch (e) {
            const logCtx = {slot: attestation.data.slot, index: attestation.data.index};

            if (e instanceof AttestationError && e.type.code === AttestationErrorCode.ATTESTATION_ALREADY_KNOWN) {
              logger.debug("Ignoring known attestation", logCtx);
              // Attestations might already be published by another node as part of a fallback setup or DVT cluster
              // and can reach our node by gossip before the api. The error can be ignored and should not result in a 500 response.
              return;
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on submitPoolAttestations [${i}]`, logCtx, e as Error);
            if (e instanceof AttestationError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(sszTypesFor(fork).SingleAttestation, attestation, "api_reject");
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing attestations", failures);
      }
    },

    async submitPoolAttesterSlashingsV2({attesterSlashing}) {
      const verifiedDomains = await validateApiAttesterSlashing(chain, attesterSlashing);
      const fork = chain.config.getForkName(Number(attesterSlashing.attestation1.data.slot));
      chain.opPool.insertAttesterSlashing(fork, attesterSlashing, verifiedDomains);
      try {
        chain.forkChoice.onAttesterSlashing(attesterSlashing);
      } catch (e) {
        logger.warn(
          "Error processing AttesterSlashing from api",
          {slot: attesterSlashing.attestation1.data.slot},
          e as Error
        );
      }
      chain.emitter.emit(routes.events.EventType.attesterSlashing, attesterSlashing);
      await network.publishAttesterSlashing(attesterSlashing);
    },

    async submitPoolProposerSlashings({proposerSlashing}) {
      const verifiedDomain = await validateApiProposerSlashing(chain, proposerSlashing);
      chain.opPool.insertProposerSlashing(proposerSlashing, verifiedDomain);
      chain.emitter.emit(routes.events.EventType.proposerSlashing, proposerSlashing);
      await network.publishProposerSlashing(proposerSlashing);
    },

    async submitPoolVoluntaryExit({signedVoluntaryExit}) {
      if (chain.config.getForkName(chain.clock.currentSlot) === ForkName.pq) {
        throw new ApiError(400, "From pq a voluntary exit is an execution layer request");
      }
      const result = await validateApiVoluntaryExit(chain, signedVoluntaryExit);

      if (result.status === "deferred") {
        const currentEpoch = chain.clock.currentEpoch;
        const inserted = chain.deferredVoluntaryExitPool.insert(signedVoluntaryExit, result.validity, currentEpoch);
        if (!inserted) {
          throw new ApiError(400, "Deferred voluntary exit pool is full or already contains this validator");
        }
        logger.info("Voluntary exit deferred until transient conditions are met", {
          validatorIndex: signedVoluntaryExit.message.validatorIndex,
          reason: result.validity,
        });
        return;
      }

      chain.opPool.insertVoluntaryExit(signedVoluntaryExit);
      chain.emitter.emit(routes.events.EventType.voluntaryExit, signedVoluntaryExit);
      await network.publishVoluntaryExit(signedVoluntaryExit);
    },

    async submitPoolBLSToExecutionChange({blsToExecutionChanges}) {
      const failures: FailureList = [];

      await Promise.all(
        blsToExecutionChanges.map(async (blsToExecutionChange, i) => {
          try {
            // Ignore even if the change exists and reprocess
            await validateApiBlsToExecutionChange(chain, blsToExecutionChange);
            const preCapella = chain.clock.currentEpoch < chain.config.CAPELLA_FORK_EPOCH;
            chain.opPool.insertBlsToExecutionChange(blsToExecutionChange, preCapella);

            chain.emitter.emit(routes.events.EventType.blsToExecutionChange, blsToExecutionChange);

            if (!preCapella) {
              await network.publishBlsToExecutionChange(blsToExecutionChange);
            }
          } catch (e) {
            failures.push({index: i, message: (e as Error).message});
            logger.verbose(
              `Error on submitPoolBLSToExecutionChange [${i}]`,
              {validatorIndex: blsToExecutionChange.message.validatorIndex},
              e as Error
            );
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing BLS to execution changes", failures);
      }
    },

    async submitPayloadAttestationMessages({payloadAttestationMessages}) {
      const seenTimestampSec = Date.now() / 1000;
      const failures: FailureList = [];

      await Promise.all(
        payloadAttestationMessages.map(async (payloadAttestationMessage, i) => {
          try {
            const validateFn = () => validateApiPayloadAttestationMessage(chain, payloadAttestationMessage);
            const {slot, beaconBlockRoot} = payloadAttestationMessage.data;
            const {attDataRootHex, validatorCommitteeIndices} = await validateGossipFnRetryUnknownRoot(
              validateFn,
              network,
              chain,
              slot,
              beaconBlockRoot
            );

            const delaySec = chain.clock.secFromSlot(slot, seenTimestampSec);
            metrics?.gossipPayloadAttestationMessage.elapsedTimeTillReceived.observe({source: OpSource.api}, delaySec);

            // A pq block carries no payload attestations: they reach fork choice only
            if (chain.config.getForkName(slot) !== ForkName.pq) {
              const insertOutcome = chain.payloadAttestationPool.add(
                payloadAttestationMessage,
                attDataRootHex,
                validatorCommitteeIndices
              );
              metrics?.opPool.payloadAttestationPool.apiInsertOutcome.inc({insertOutcome});
            }

            if (slot === chain.clock.currentSlot) {
              chain.forkChoice.notifyPtcMessages(
                toRootHex(payloadAttestationMessage.data.beaconBlockRoot),
                payloadAttestationMessage.data.slot,
                validatorCommitteeIndices,
                payloadAttestationMessage.data.payloadPresent,
                payloadAttestationMessage.data.blobDataAvailable
              );
            }

            chain.emitter.emit(routes.events.EventType.payloadAttestationMessage, {
              version: chain.config.getForkName(slot),
              data: payloadAttestationMessage,
            });

            const voteObserver = chain.ptcTelemetry?.votePublication(
              slot,
              chain.config.forkBoundary2ForkDigestHex(chain.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot))),
              () => ({
                kind: "payload_attestation_message",
                value: payloadAttestationMessage,
                signedVoteRoot:
                  chain.config.getForkName(slot) === ForkName.pq
                    ? ssz.pq.PayloadAttestationMessage.hashTreeRoot(
                        payloadAttestationMessage as pq.PayloadAttestationMessage
                      )
                    : ssz.gloas.PayloadAttestationMessage.hashTreeRoot(
                        payloadAttestationMessage as gloas.PayloadAttestationMessage
                      ),
              })
            );
            await network.publishPayloadAttestationMessage(payloadAttestationMessage, voteObserver);
          } catch (e) {
            const logCtx = {
              slot: payloadAttestationMessage.data.slot,
              validatorIndex: payloadAttestationMessage.validatorIndex,
              beaconBlockRoot: toRootHex(payloadAttestationMessage.data.beaconBlockRoot),
            };

            if (
              e instanceof PayloadAttestationError &&
              e.type.code === PayloadAttestationErrorCode.PAYLOAD_ATTESTATION_ALREADY_KNOWN
            ) {
              logger.debug("Ignoring known payload attestation message", logCtx);
              return;
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(`Error on submitPayloadAttestationMessages [${i}]`, logCtx, e as Error);
            if (e instanceof PayloadAttestationError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(
                getGloasMessageTypes(chain.config, payloadAttestationMessage.data.slot).PayloadAttestationMessage,
                payloadAttestationMessage,
                "api_reject"
              );
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing payload attestation messages", failures);
      }
    },

    /**
     * POST `/eth/v1/beacon/pool/sync_committees`
     *
     * Submits sync committee signature objects to the node.
     * Sync committee signatures are not present in phase0, but are required for Altair networks.
     * If a sync committee signature is validated successfully the node MUST publish that sync committee signature on all applicable subnets.
     * If one or more sync committee signatures fail validation the node MUST return a 400 error with details of which sync committee signatures have failed, and why.
     *
     * https://github.com/ethereum/beacon-APIs/pull/135
     */
    async submitPoolSyncCommitteeSignatures({signatures}) {
      // Fetch states for all slots of the `signatures`
      const slots = new Set<Epoch>();
      for (const signature of signatures) {
        slots.add(signature.slot);
      }

      // TODO: Fetch states at signature slots
      const state = chain.getHeadState();
      if (!isStatePostAltair(state)) {
        throw new ApiError(400, "Sync committee pool is not supported before Altair");
      }

      const failures: FailureList = [];

      await Promise.all(
        signatures.map(async (signature, i) => {
          try {
            const synCommittee = state.getIndexedSyncCommittee(signature.slot);
            const indexesInCommittee = synCommittee.validatorIndexMap.get(signature.validatorIndex);
            if (indexesInCommittee === undefined || indexesInCommittee.length === 0) {
              throw new SyncCommitteeError(GossipAction.REJECT, {
                code: SyncCommitteeErrorCode.VALIDATOR_NOT_IN_SYNC_COMMITTEE,
                validatorIndex: signature.validatorIndex,
              });
            }

            // Verify signature only, all other data is very likely to be correct, since the `signature` object is created by this node.
            // Worst case if `signature` is not valid, gossip peers will drop it and slightly downscore us.
            await validateApiSyncCommittee(chain, signature);

            // The same validator can appear multiple times in the sync committee. It can appear multiple times per
            // subnet even. First compute on which subnet the signature must be broadcasted to.
            const subnets: number[] = [];
            // same to api attestation, we allow api SyncCommittee to be added to pool even when it's late
            // see https://github.com/ChainSafe/lodestar/issues/7548
            const priority = true;

            for (const indexInCommittee of indexesInCommittee) {
              // Sync committee subnet members are just sequential in the order they appear in SyncCommitteeIndexes array
              const subnet = Math.floor(indexInCommittee / SYNC_COMMITTEE_SUBNET_SIZE);
              const indexInSubcommittee = indexInCommittee % SYNC_COMMITTEE_SUBNET_SIZE;
              chain.syncCommitteeMessagePool.add(subnet, signature, indexInSubcommittee, priority);

              // Cheap de-duplication code to avoid using a Set. indexesInCommittee is always sorted
              if (subnets.length === 0 || subnets.at(-1) !== subnet) {
                subnets.push(subnet);
              }
            }

            // TODO: Broadcast at once to all topics
            await Promise.all(subnets.map(async (subnet) => network.publishSyncCommitteeSignature(signature, subnet)));
          } catch (e) {
            // TODO: gossipsub should allow publishing same message to different topics
            // https://github.com/ChainSafe/js-libp2p-gossipsub/issues/272
            if ((e as Error).message === "PublishError.Duplicate") {
              return;
            }

            failures.push({index: i, message: (e as Error).message});
            logger.verbose(
              `Error on submitPoolSyncCommitteeSignatures [${i}]`,
              {slot: signature.slot, validatorIndex: signature.validatorIndex},
              e as Error
            );
            if (e instanceof SyncCommitteeError && e.action === GossipAction.REJECT) {
              chain.persistInvalidSszValue(ssz.altair.SyncCommitteeMessage, signature, "api_reject");
            }
          }
        })
      );

      if (failures.length > 0) {
        throw new IndexedError("Error processing sync committee signatures", failures);
      }
    },
  };
}
