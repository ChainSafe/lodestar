import {routes} from "@lodestar/api";
import {izar, ssz} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {AttestationError, GossipAction} from "../../chain/errors/index.js";
import {IBeaconChain} from "../../chain/index.js";
import {addPqAggregate} from "../../chain/pq/index.js";
import {
  AggregateAndProofValidationResult,
  validateApiPqAggregate,
  validatePqAggregateHeader,
} from "../../chain/validation/aggregateAndProof.js";
import {NetworkEvent, NetworkEventBus} from "../events.js";

export type PqAggregateHandlerModules = {
  chain: IBeaconChain;
  events: NetworkEventBus;
  logger: Logger;
};

/**
 * The main-thread side of waggle aggregate dissemination: the worker tracks pieces and asks for
 * the checks that need the chain. A header is checked as soon as it arrives with a first chunk;
 * the proof once every chunk arrived, after which the aggregate enters the pool and fork choice.
 */
export function subscribePqAggregateEvents(modules: PqAggregateHandlerModules): void {
  const {chain, events, logger} = modules;

  events.on(NetworkEvent.pqAggregateHeaderToValidate, async ({aggregateKey, headerBytes}) => {
    let valid = false;
    let reject = false;
    try {
      const signedHeader = ssz.izar.SignedAggregateHeader.deserialize(headerBytes);
      await validatePqAggregateHeader(chain, signedHeader);
      valid = true;
    } catch (e) {
      reject = e instanceof AttestationError && e.action === GossipAction.REJECT;
      logger.debug("Invalid aggregate header", {aggregateKey, reject}, e as Error);
    }
    events.emit(NetworkEvent.pqAggregateHeaderValidationResult, {aggregateKey, valid, reject});
  });

  events.on(NetworkEvent.pqAggregateIncomplete, (event) => {
    chain.pqTelemetry?.waggleAggregateIncomplete(event);
  });

  events.on(NetworkEvent.pqAggregateCompleted, async ({aggregateKey, headerBytes, proofBytes, telemetry}) => {
    const attempt = telemetry && chain.pqTelemetry?.waggleAggregateReceived(telemetry.topic, telemetry);

    let signedPqAggregate: izar.SignedPqAggregate;
    try {
      signedPqAggregate = {
        signedAggregateHeader: ssz.izar.SignedAggregateHeader.deserialize(headerBytes),
        proof: proofBytes,
      };
    } catch (e) {
      attempt?.onMalformed();
      logger.debug("Invalid completed aggregate encoding", {aggregateKey}, e as Error);
      events.emit(NetworkEvent.pqAggregateInvalid, {aggregateKey});
      return;
    }

    const {message} = signedPqAggregate.signedAggregateHeader;
    const aggregateAndProof: izar.AggregateAndProof = {
      aggregatorIndex: message.aggregatorIndex,
      aggregate: message.aggregate,
      proof: signedPqAggregate.proof,
    };

    let validationResult: AggregateAndProofValidationResult;
    try {
      attempt?.onValidationStart(aggregateAndProof, null);
      validationResult = await validateApiPqAggregate(chain, signedPqAggregate);
      attempt?.onValidated(validationResult.committeeValidatorIndices.length);
    } catch (e) {
      attempt?.onRefused(e);
      const reject = e instanceof AttestationError && e.action === GossipAction.REJECT;
      logger.debug("Invalid completed aggregate", {aggregateKey, reject}, e as Error);
      if (reject) {
        events.emit(NetworkEvent.pqAggregateInvalid, {aggregateKey});
      }
      return;
    }

    try {
      const {indexedAttestation, attDataRootHex} = validationResult;
      const insertOutcome = addPqAggregate(
        chain.config,
        chain.pqAttestationPool,
        chain.getXmssPubkey,
        aggregateAndProof,
        attDataRootHex,
        indexedAttestation.attestingIndices
      );
      attempt?.onPool(insertOutcome);
      logger.debug("Imported waggle aggregate", {aggregateKey, insertOutcome});

      chain.forkChoice.onAttestation(indexedAttestation, attDataRootHex);
      chain.emitter.emit(routes.events.EventType.attestation, message.aggregate);
    } catch (e) {
      attempt?.onPoolError();
      logger.debug("Error importing completed aggregate", {aggregateKey}, e as Error);
    }
  });
}
