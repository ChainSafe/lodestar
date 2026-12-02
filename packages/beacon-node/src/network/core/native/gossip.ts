import {setMaxListeners} from "node:events";
import {setImmediate as yieldToIO} from "node:timers/promises";
import {TopicValidatorResult} from "@libp2p/gossipsub";
import {PublishOpts} from "@libp2p/gossipsub/types";
import {BeaconConfig} from "@lodestar/config";
import {DependencyCheck, GossipJob, GossipMessage, NativeNetwork, Verdict} from "@lodestar/native/network";
import {ForkSeq} from "@lodestar/params";
import {GossipPeerReport} from "../../gossip/interface.js";
import {parseGossipTopic} from "../../gossip/topic.js";
import {NetworkOptions} from "../../options.js";
import {SourcedGossipsubMessage} from "../../processor/types.js";
import {NativeNetworkError, NativeNetworkErrorCode} from "./errors.js";
import type {NativeGossipExecutor} from "./executor.js";
import type {NativePeerReports} from "./reports.js";

type GossipExecutor = Pick<NativeGossipExecutor, "check" | "ready" | "execute" | "observe" | "subscribeCapacity">;

/** A message decoded from SEACAST segments has no sender: nobody is reported for it. */
const reportNobody: GossipPeerReport = () => {};

const verdicts: Record<TopicValidatorResult, Verdict> = {
  [TopicValidatorResult.Accept]: "accept",
  [TopicValidatorResult.Reject]: "reject",
  [TopicValidatorResult.Ignore]: "ignore",
};

export class NativeGossip {
  private closed = false;
  private readonly publicationAbort = new AbortController();
  private processor: GossipExecutor | undefined;
  private capacityWake: (() => void) | undefined;
  private unsubscribeCapacity: (() => void) | undefined;
  constructor(
    private readonly network: Pick<
      NativeNetwork,
      | "publish"
      | "waitForPublicationCapacity"
      | "limits"
      | "blockImported"
      | "dropQueuedGossip"
      | "seacastBlockInstalled"
      | "seacastBlockRemoved"
    >,
    private readonly config: BeaconConfig,
    private readonly opts: NetworkOptions,
    private readonly onError: (error: unknown) => void,
    private readonly reports: Pick<NativePeerReports, "forGossip">
  ) {
    setMaxListeners(0, this.publicationAbort.signal);
  }
  attach(processor: GossipExecutor): void {
    if (this.closed || this.processor)
      throw new NativeNetworkError({
        code: NativeNetworkErrorCode.CONFIGURATION,
        resource: "gossip executor attachment",
      });
    this.processor = processor;
    if (this.capacityWake) {
      this.unsubscribeCapacity = processor.subscribeCapacity(this.capacityWake);
      this.capacityWake();
    }
  }
  subscribeCapacity(wake: () => void): () => void {
    if (this.capacityWake)
      throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "capacity subscription"});
    this.capacityWake = wake;
    this.unsubscribeCapacity = this.processor?.subscribeCapacity(wake);
    return () => {
      if (this.capacityWake !== wake) return;
      this.unsubscribeCapacity?.();
      this.unsubscribeCapacity = undefined;
      this.capacityWake = undefined;
    };
  }
  notifyBlock(root: Uint8Array): void {
    if (!this.closed) this.network.blockImported(root);
  }
  dropQueued(): void {
    if (!this.closed) this.network.dropQueuedGossip();
  }
  /** Whether SEACAST takes the segments of a block of `slot`. */
  takesSegments(slot: number): boolean {
    return !this.closed && this.network.limits.seacast && this.config.getForkSeq(slot) >= ForkSeq.gloas;
  }
  /**
   * The Gloas and Heze bids commit no segment descriptor, so an installed block commits none.
   * Resolves false where the network did not take the block, which the caller then tells again.
   */
  async blockInstalled(root: Uint8Array, slot: number): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.network.seacastBlockInstalled(root, BigInt(slot), null);
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }
  blockRemoved(root: Uint8Array): void {
    if (this.closed) return;
    this.network.seacastBlockRemoved(root).catch(this.onError);
  }
  /** Whether ordinary gossip can execute now; urgent gossip always can. */
  ready(): boolean {
    return this.processor?.ready() ?? false;
  }
  checkDependencies(checks: readonly DependencyCheck[]): boolean[] {
    return this.attached().check(checks);
  }
  /** One verdict per message, in order. Observer failures do not change the verdicts. */
  async validate(job: GossipJob): Promise<Verdict[]> {
    const processor = this.attached();
    const messages = job.messages.map((message) => this.prepare(message));
    const results = await processor.execute(messages, job.grouped);
    try {
      processor.observe(messages, results);
    } catch (error) {
      this.onError(error);
    }
    return messages.map((_, i) => verdicts[results[i] ?? TopicValidatorResult.Ignore]);
  }
  private attached(): GossipExecutor {
    if (!this.processor)
      throw new NativeNetworkError({code: NativeNetworkErrorCode.CONFIGURATION, resource: "gossip executor"});
    return this.processor;
  }
  private prepare(message: GossipMessage): SourcedGossipsubMessage {
    const {peerId} = message;
    return {
      topic: parseGossipTopic(this.config, message.topic),
      msg: {type: "unsigned", topic: message.topic, data: message.data},
      msgId: Buffer.from(message.id).toString("hex"),
      propagationSource: peerId ?? undefined,
      reportPeer: peerId === null ? reportNobody : this.reports.forGossip({...message, peerId}),
      clientAgent: "unknown",
      clientVersion: "unknown",
      indexed: message.attestationData ?? undefined,
      msgSlot: message.slot === null || message.slot === undefined ? undefined : Number(message.slot),
      seenTimestampSec: message.receivedAtUnixMs / 1000,
      startProcessUnixSec: null,
    };
  }
  async publish(topic: string, data: Uint8Array, opts?: PublishOpts): Promise<number> {
    if (this.closed)
      throw new NativeNetworkError({code: NativeNetworkErrorCode.CLOSED, resource: "gossip publication"});
    if (opts?.batchPublish === false)
      throw new NativeNetworkError({
        code: NativeNetworkErrorCode.UNAVAILABLE,
        resource: "unbatched gossip publication",
      });
    const options = {
      allowZeroPeers: opts?.allowPublishToZeroTopicPeers ?? this.opts.allowPublishToZeroPeers ?? false,
      ignoreDuplicate: opts?.ignoreDuplicatePublishError ?? false,
      flood: opts?.floodPublish ?? !this.opts.disableFloodPublish,
    };
    const deadline = performance.now() + this.network.limits.publicationMaxWaitMs;
    for (;;) {
      if (this.closed)
        throw new NativeNetworkError({code: NativeNetworkErrorCode.CLOSED, resource: "gossip publication"});
      const maxQueue = Math.floor(deadline - performance.now());
      if (maxQueue < 1) throw publicationExpired();
      try {
        return (await this.network.publish(topic, data, {...options, maxQueueMs: maxQueue})).queued;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "NetworkGossipPublishFailed") throw error;
        if (!("reason" in error)) throw error;
        if (error.reason === "duplicate") throw new Error("PublishError.Duplicate", {cause: error});
        if (error.reason !== "admission_full" || !("capacityToken" in error) || typeof error.capacityToken !== "string")
          throw error;
        await this.waitForPublication(error.capacityToken, deadline);
      }
    }
  }

  private async waitForPublication(token: string, deadline: number): Promise<void> {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout < 1) throw publicationExpired();
    try {
      await this.network.waitForPublicationCapacity(token, {signal: this.publicationAbort.signal, timeoutMs: timeout});
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "NetworkPublicationCapacityTimeout")
        throw publicationExpired();
      throw error;
    }
    // A changed revision may already be stale. Let settlements and other host work run before retrying.
    await yieldToIO();
  }

  close(): void {
    this.closed = true;
    this.publicationAbort.abort();
  }
}

function publicationExpired(): Error {
  return Object.assign(new Error("Native gossip publication expired"), {
    code: "NetworkGossipPublishFailed",
    reason: "expired",
  });
}
