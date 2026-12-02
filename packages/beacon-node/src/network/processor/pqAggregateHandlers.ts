import {routes} from "@lodestar/api";
import {pq, ssz} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {AttestationError, GossipAction} from "../../chain/errors/index.js";
import {IBeaconChain} from "../../chain/index.js";
import {addPqAggregate} from "../../chain/pq/index.js";
import {validateApiPqAggregate, validatePqAggregateHeader} from "../../chain/validation/aggregateAndProof.js";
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
      const signedHeader = ssz.pq.SignedAggregateHeader.deserialize(headerBytes);
      await validatePqAggregateHeader(chain, signedHeader);
      valid = true;
    } catch (e) {
      reject = e instanceof AttestationError && e.action === GossipAction.REJECT;
      logger.debug("Invalid aggregate header", {aggregateKey, reject}, e as Error);
    }
    events.emit(NetworkEvent.pqAggregateHeaderValidationResult, {aggregateKey, valid, reject});
  });

  events.on(NetworkEvent.pqAggregateCompleted, async ({aggregateKey, headerBytes, proofBytes}) => {
    let signedPqAggregate: pq.SignedPqAggregate;
    try {
      signedPqAggregate = {
        signedAggregateHeader: ssz.pq.SignedAggregateHeader.deserialize(headerBytes),
        proof: proofBytes,
      };
    } catch (e) {
      logger.debug("Invalid completed aggregate encoding", {aggregateKey}, e as Error);
      events.emit(NetworkEvent.pqAggregateInvalid, {aggregateKey});
      return;
    }

    try {
      const {indexedAttestation, attDataRootHex} = await validateApiPqAggregate(chain, signedPqAggregate);
      const {message} = signedPqAggregate.signedAggregateHeader;

      const insertOutcome = addPqAggregate(
        chain.config,
        chain.pqAttestationPool,
        {aggregatorIndex: message.aggregatorIndex, aggregate: message.aggregate, proof: signedPqAggregate.proof},
        attDataRootHex,
        indexedAttestation.attestingIndices
      );
      logger.debug("Imported waggle aggregate", {aggregateKey, insertOutcome});

      chain.forkChoice.onAttestation(indexedAttestation, attDataRootHex);
      chain.emitter.emit(routes.events.EventType.attestation, message.aggregate);
    } catch (e) {
      const reject = e instanceof AttestationError && e.action === GossipAction.REJECT;
      logger.debug("Invalid completed aggregate", {aggregateKey, reject}, e as Error);
      if (reject) {
        events.emit(NetworkEvent.pqAggregateInvalid, {aggregateKey});
      }
    }
  });
}
