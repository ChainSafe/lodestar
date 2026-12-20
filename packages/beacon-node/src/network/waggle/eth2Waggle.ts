import snappyWasm from "@chainsafe/snappy-wasm";
import {BeaconConfig, ForkBoundary} from "@lodestar/config";
import {
  AGGREGATORS_PER_COMMITTEE,
  MAX_COMMITTEES_PER_SLOT_PQ,
  TOTAL_PROOF_CHUNKS,
  isForkPostIzar,
} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {Waggle, waggle} from "@lodestar/waggle";
import {WagglePublishResult, captureRawTimePoint} from "../../chain/pq/telemetry/types.js";
import {IClock} from "../../util/clock.js";
import {NetworkEvent, NetworkEventBus} from "../events.js";
import {Libp2p} from "../interface.js";
import {PeerAction} from "../peers/score/interface.js";
import {
  AggregateDissemination,
  AggregateDisseminationCallbacks,
  AggregateKey,
  PUSH_PEERS,
  aggregateKeyOf,
  maxPieceLength,
} from "./aggregateDissemination.js";

const WAGGLE_TOPIC_TYPE = "beacon_aggregate_and_proof";
const WAGGLE_FRAME_HEADROOM = 1024;
/** First announcements of aggregates accepted from one peer in a second: four slots' worth at once */
const FIRST_ANNOUNCEMENTS_PER_SECOND = 4 * MAX_COMMITTEES_PER_SLOT_PQ * AGGREGATORS_PER_COMMITTEE;
/** One step sends a peer one chunk, so no push needs more steps than this */
const MAX_PUSH_STEPS = PUSH_PEERS * TOTAL_PROOF_CHUNKS;
/**
 * A step sends one chunk to each peer it reaches, and every chunk is pushed to `PUSH_PEERS` peers,
 * so a step can start on this many peers. With fewer, all chunks go to the first peers reached.
 */
const PUSH_FANOUT = PUSH_PEERS * TOTAL_PROOF_CHUNKS;

export function waggleTopicAtBoundary(config: BeaconConfig, boundary: ForkBoundary): string {
  const forkDigestHex = config.forkBoundary2ForkDigestHex(boundary);
  return `/eth2/${forkDigestHex}/${WAGGLE_TOPIC_TYPE}/ssz_snappy`;
}

export type Eth2WaggleModules = {
  config: BeaconConfig;
  libp2p: Libp2p;
  logger: Logger;
  clock: IClock;
  events: NetworkEventBus;
  reportPeer: (peer: string, action: PeerAction, actionName: string) => void;
  telemetryEnabled?: boolean;
};

/**
 * The waggle side of the aggregate topic: from the Izar fork the `beacon_aggregate_and_proof`
 * gossipsub topic is replaced by a waggle topic of the same name, carrying aggregates as a signed
 * header and the chunks of their proof. One dissemination engine runs per fork digest.
 */
export class Eth2Waggle {
  private readonly config: BeaconConfig;
  private readonly logger: Logger;
  private readonly clock: IClock;
  private readonly events: NetworkEventBus;
  private readonly reportPeer: Eth2WaggleModules["reportPeer"];
  private readonly telemetryEnabled: boolean;
  private readonly waggle: Waggle;
  private readonly engines = new Map<string, AggregateDissemination>();
  private readonly engineByAggregate = new Map<AggregateKey, AggregateDissemination>();
  /** Objects being pushed, and whether a push was asked for again meanwhile */
  private readonly pushing = new Map<string, boolean>();

  constructor(modules: Eth2WaggleModules) {
    this.config = modules.config;
    this.logger = modules.logger;
    this.clock = modules.clock;
    this.events = modules.events;
    this.reportPeer = modules.reportPeer;
    this.telemetryEnabled = modules.telemetryEnabled ?? false;

    this.waggle = waggle({
      maxFrameSize: snappyWasm.max_compress_len(maxPieceLength()) + WAGGLE_FRAME_HEADROOM,
      maxObjectIdLength: ssz.izar.AggregateId.fixedSize ?? 48,
      maxMetadataLength: ssz.izar.ProofChunkMetadata.fixedSize ?? 16,
      metadataRateLimitPoints: FIRST_ANNOUNCEMENTS_PER_SECOND,
    })(modules.libp2p.services.components);

    this.waggle.addEventListener("protocol:violation", ({detail}) => {
      const peer = detail.peerId.toString();
      this.logger.debug("Waggle protocol violation", {peer, reason: detail.reason});
      this.reportPeer(peer, PeerAction.MidToleranceError, `waggle_${detail.reason}`);
    });
    this.waggle.addEventListener("pieces:reject", ({detail}) => {
      this.logger.debug("Rejected waggle pieces", {peer: detail.from.toString()});
    });
    this.waggle.addEventListener("metadata:reject", ({detail}) => {
      this.logger.debug("Rejected waggle metadata", {peer: detail.from.toString()});
    });
    this.waggle.addEventListener("limit:exceeded", ({detail}) => {
      this.logger.debug("Waggle limit exceeded", {peer: detail.peerId?.toString(), limit: detail.limit});
    });
    this.waggle.addEventListener("peer:slow", ({detail}) => {
      this.logger.debug("Waggle peer does not keep up", {peer: detail.peerId.toString()});
    });
    this.waggle.addEventListener("handler:error", ({detail}) => {
      this.logger.debug("Error handling waggle frame", {peer: detail.from?.toString()}, detail.err);
    });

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
    if (!isForkPostIzar(boundary.fork)) {
      return;
    }

    const topic = waggleTopicAtBoundary(this.config, boundary);
    if (this.engines.has(topic)) {
      return;
    }

    const callbacks: AggregateDisseminationCallbacks = {
      validateHeader: (key, headerBytes, from) => {
        this.engineByAggregate.set(key, engine);
        this.events.emit(NetworkEvent.pqAggregateHeaderToValidate, {aggregateKey: key, headerBytes, from});
      },
      onCompleted: (key, headerBytes, proofBytes, from, telemetry) => {
        this.events.emit(NetworkEvent.pqAggregateCompleted, {
          aggregateKey: key,
          headerBytes,
          proofBytes,
          from,
          telemetry: telemetry && {...telemetry, topic},
        });
      },
      onIncomplete: (event) => {
        this.events.emit(NetworkEvent.pqAggregateIncomplete, {topic, ...event});
      },
      push: (objectId) => {
        this.push(topic, objectId).catch((e) => {
          this.logger.debug("Error pushing aggregate pieces", {topic}, e as Error);
        });
      },
      advertise: (objectId) => {
        this.waggle.advertise(topic, objectId).catch((e) => {
          this.logger.debug("Error advertising aggregate", {topic}, e as Error);
        });
      },
      forget: (objectId) => {
        // The engine no longer tracks the aggregate, nothing waits for a verdict on its header
        this.engineByAggregate.delete(aggregateKeyOf(objectId));
        this.waggle.forget(topic, objectId);
      },
      peerCount: () => this.waggle.getSubscribers(topic).length,
      peers: () => this.waggle.getSubscribers(topic).map((peerId) => peerId.toString()),
      penalize: (peer, reason) => {
        this.logger.debug("Penalizing waggle peer", {peer, reason});
        this.reportPeer(peer, PeerAction.MidToleranceError, reason);
      },
    };
    const engine = new AggregateDissemination(this.config, this.clock, this.logger, callbacks, this.telemetryEnabled);

    this.engines.set(topic, engine);
    engine.start();

    await this.waggle.subscribe(
      topic,
      {
        getMetadata: engine.getMetadata,
        getPieces: engine.getPieces,
        onPieces: engine.onPieces,
        onMetadata: engine.onMetadata,
        onPeerMetadata: engine.onPeerMetadata,
      },
      {publishFanout: PUSH_FANOUT, metadataFanout: Number.POSITIVE_INFINITY}
    );
    this.logger.info("Subscribed waggle aggregate topic", {topic});
  }

  async unsubscribeTopicsAtBoundary(boundary: ForkBoundary): Promise<void> {
    if (!isForkPostIzar(boundary.fork)) {
      return;
    }

    const topic = waggleTopicAtBoundary(this.config, boundary);
    const engine = this.engines.get(topic);
    if (engine == null) {
      return;
    }

    engine.stop();
    this.engines.delete(topic);
    for (const [key, keyEngine] of this.engineByAggregate) {
      if (keyEngine === engine) this.engineByAggregate.delete(key);
    }
    await this.waggle.unsubscribe(topic);
    this.logger.info("Unsubscribed waggle aggregate topic", {topic});
  }

  /** The aggregator's own aggregate enters dissemination with every chunk held */
  publishPqAggregate(headerBytes: Uint8Array, proofBytes: Uint8Array): WagglePublishResult {
    const signedHeader = ssz.izar.SignedAggregateHeader.deserialize(headerBytes);
    const slot = signedHeader.message.aggregate.data.slot;
    const boundary = this.config.getForkBoundaryAtEpoch(computeEpochAtSlot(slot));
    const topic = waggleTopicAtBoundary(this.config, boundary);
    const engine = this.engines.get(topic);
    if (engine == null) {
      this.logger.warn("No waggle topic subscribed for aggregate", {slot});
      return {outcome: "no_topic", at: captureRawTimePoint()};
    }

    const invoked = captureRawTimePoint();
    engine.publishLocalAggregate(signedHeader, proofBytes);
    return {outcome: "accepted", invoked, at: captureRawTimePoint()};
  }

  /**
   * One step offers each peer a single chunk, so steps repeat until none sends anything. Pushes
   * of one object asked for meanwhile join the one that is running.
   */
  private async push(topic: string, objectId: Uint8Array): Promise<void> {
    const objectKey = Buffer.from(objectId).toString("base64");
    if (this.pushing.has(objectKey)) {
      this.pushing.set(objectKey, true);
      return;
    }

    this.pushing.set(objectKey, false);
    try {
      for (let step = 0; step < MAX_PUSH_STEPS; step++) {
        const {sentTo} = await this.waggle.publish(topic, objectId);
        if (sentTo.length === 0 && this.pushing.get(objectKey) !== true) {
          break;
        }
        this.pushing.set(objectKey, false);
      }
    } finally {
      this.pushing.delete(objectKey);
    }
  }
}
