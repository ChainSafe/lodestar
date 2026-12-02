import type {Waggle} from "@libp2p/waggle";
import {waggle} from "@libp2p/waggle";
import snappyWasm from "@chainsafe/snappy-wasm";
import {BeaconConfig, ForkBoundary} from "@lodestar/config";
import {ForkName} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {IClock} from "../../util/clock.js";
import {NetworkEvent, NetworkEventBus} from "../events.js";
import {Libp2p} from "../interface.js";
import {AggregateDissemination, AggregateKey, maxPieceLength} from "./aggregateDissemination.js";

const WAGGLE_TOPIC_TYPE = "beacon_aggregate_and_proof";
const WAGGLE_FRAME_HEADROOM = 1024;

export type Eth2WaggleModules = {
  config: BeaconConfig;
  libp2p: Libp2p;
  logger: Logger;
  clock: IClock;
  events: NetworkEventBus;
};

/**
 * The waggle side of the aggregate topic: from the pq fork the `beacon_aggregate_and_proof`
 * gossipsub topic is replaced by a waggle topic of the same name, carrying aggregates as a signed
 * header and the chunks of their proof. One dissemination engine runs per fork digest.
 */
export class Eth2Waggle {
  private readonly config: BeaconConfig;
  private readonly logger: Logger;
  private readonly clock: IClock;
  private readonly events: NetworkEventBus;
  private readonly waggle: Waggle;
  private readonly engines = new Map<string, AggregateDissemination>();
  private readonly engineByAggregate = new Map<AggregateKey, AggregateDissemination>();

  constructor(modules: Eth2WaggleModules) {
    this.config = modules.config;
    this.logger = modules.logger;
    this.clock = modules.clock;
    this.events = modules.events;

    this.waggle = waggle({
      maxFrameSize: snappyWasm.max_compress_len(maxPieceLength()) + WAGGLE_FRAME_HEADROOM,
      maxObjectIdLength: ssz.pq.AggregateId.fixedSize ?? 48,
      maxMetadataLength: ssz.pq.ProofChunkMetadata.fixedSize ?? 16,
    })(modules.libp2p.services.components);

    this.events.on(NetworkEvent.pqAggregateHeaderValidationResult, ({aggregateKey, valid, reject}) => {
      this.engineByAggregate.get(aggregateKey)?.onHeaderVerdict(aggregateKey, {valid, reject});
      if (!valid) {
        this.engineByAggregate.delete(aggregateKey);
      }
    });
    this.events.on(NetworkEvent.pqAggregateInvalid, ({aggregateKey}) => {
      this.engineByAggregate.get(aggregateKey)?.onAggregateInvalid(aggregateKey);
    });
  }

  async start(): Promise<void> {
    await (this.waggle as Waggle & {start(): Promise<void>}).start();
  }

  async stop(): Promise<void> {
    for (const engine of this.engines.values()) {
      engine.stop();
    }
    this.engines.clear();
    this.engineByAggregate.clear();
    await (this.waggle as Waggle & {stop(): Promise<void>}).stop();
  }

  async subscribeTopicsAtBoundary(boundary: ForkBoundary): Promise<void> {
    if (boundary.fork !== ForkName.pq) {
      return;
    }

    const topic = this.topicAtBoundary(boundary);
    if (this.engines.has(topic)) {
      return;
    }

    const engine = new AggregateDissemination(this.config, this.clock, this.logger, {
      validateHeader: (key, headerBytes, from) => {
        this.engineByAggregate.set(key, engine);
        this.events.emit(NetworkEvent.pqAggregateHeaderToValidate, {aggregateKey: key, headerBytes, from});
      },
      onCompleted: (key, headerBytes, proofBytes, from) => {
        this.events.emit(NetworkEvent.pqAggregateCompleted, {aggregateKey: key, headerBytes, proofBytes, from});
      },
      publish: (objectId) => {
        this.waggle.publish(topic, objectId).catch((e) => {
          this.logger.debug("Error publishing aggregate pieces", {topic}, e as Error);
        });
      },
      advertise: (objectId, fanout) => {
        this.waggle.advertise(topic, objectId, fanout != null ? {fanout} : undefined).catch((e) => {
          this.logger.debug("Error advertising aggregate", {topic}, e as Error);
        });
      },
      forget: (objectId) => {
        this.waggle.forget(topic, objectId);
      },
    });

    this.engines.set(topic, engine);
    engine.start();

    await this.waggle.subscribe(topic, {
      getMetadata: engine.getMetadata,
      getPieces: engine.getPieces,
      onPieces: engine.onPieces,
      onMetadata: engine.onMetadata,
    });
    this.logger.info("Subscribed waggle aggregate topic", {topic});
  }

  async unsubscribeTopicsAtBoundary(boundary: ForkBoundary): Promise<void> {
    if (boundary.fork !== ForkName.pq) {
      return;
    }

    const topic = this.topicAtBoundary(boundary);
    const engine = this.engines.get(topic);
    if (engine == null) {
      return;
    }

    engine.stop();
    this.engines.delete(topic);
    await this.waggle.unsubscribe(topic);
    this.logger.info("Unsubscribed waggle aggregate topic", {topic});
  }

  /** The aggregator's own aggregate enters dissemination with every chunk held */
  publishPqAggregate(headerBytes: Uint8Array, proofBytes: Uint8Array): void {
    const signedHeader = ssz.pq.SignedAggregateHeader.deserialize(headerBytes);
    const slot = signedHeader.message.aggregate.data.slot;
    const boundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot));
    const topic = this.topicAtBoundary(boundary);
    const engine = this.engines.get(topic);
    if (engine == null) {
      this.logger.warn("No waggle topic subscribed for aggregate", {slot});
      return;
    }

    engine.publishLocalAggregate(signedHeader, proofBytes);
  }

  private topicAtBoundary(boundary: ForkBoundary): string {
    const forkDigestHex = this.config.forkBoundary2ForkDigestHex(boundary);
    return `/eth2/${forkDigestHex}/${WAGGLE_TOPIC_TYPE}/ssz_snappy`;
  }
}
