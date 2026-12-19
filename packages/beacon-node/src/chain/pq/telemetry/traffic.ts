export const TRAFFIC_BUCKET_NS = 100_000_000;
export const TRAFFIC_BUCKETS = 10;
/** Completed windows held until they are taken: the older are lost */
export const TRAFFIC_WINDOWS_RETAINED = 8;

const WINDOW_NS = TRAFFIC_BUCKET_NS * TRAFFIC_BUCKETS;
/** Of a bucket: bytes and copies received, bytes and copies sent */
const FIELDS = 4;
const RX = 0;
const TX = 2;

/** A second of the copies of a topic's messages, in ten buckets */
export type PqTrafficWindow = {
  topic: string;
  /** When it begins, of the monotonic clock every thread of the process reads: `process.hrtime.bigint()` */
  startMonoNs: bigint;
  /** Of each bucket in turn: payload bytes and copies received, payload bytes and copies sent */
  counts: number[];
};

export type PqTrafficBatch = {
  windows: PqTrafficWindow[];
  /** Windows, of every topic at once, closed and not taken in time: what they held is unknown */
  lostWindows: number;
};

/**
 * Counts the copies of the messages of a fixed set of topics that gossip receives and sends, in
 * windows of a second that begin when it is made. A copy falls in the bucket of the time it is
 * counted at.
 *
 * It lives where gossip does, and holds numbers alone: what it counted is taken once a second.
 */
export class PqTrafficObserver {
  private readonly topics: string[];
  private readonly topicIndexes = new Map<string, number>();
  private readonly originMonoNs: bigint;
  private readonly completed: {window: number; counts: Float64Array}[] = [];
  private current: Float64Array;
  private window = 0;
  private lostWindows = 0;

  constructor(
    topics: string[],
    private readonly now: () => bigint = () => process.hrtime.bigint()
  ) {
    // The fork boundaries of one fork share its topic: a blob schedule entry at the epoch of a fork is a second one
    this.topics = Array.from(new Set(topics));
    for (const [index, topic] of this.topics.entries()) this.topicIndexes.set(topic, index);
    this.current = new Float64Array(this.topics.length * TRAFFIC_BUCKETS * FIELDS);
    this.originMonoNs = now();
  }

  /** A copy of a message of `topic` came, of `payloadBytes` */
  onReceived(topic: string, payloadBytes: number): void {
    this.count(topic, RX, payloadBytes, 1);
  }

  /** A message of `topic`, of `payloadBytes`, went into the outbound queues of `copies` peers */
  onSent(topic: string, payloadBytes: number, copies: number): void {
    if (copies > 0) this.count(topic, TX, payloadBytes * copies, copies);
  }

  /**
   * The windows closed by now and not taken yet: of a topic `isObserved` holds for, or that had
   * traffic.
   */
  take(isObserved: (topic: string) => boolean): PqTrafficBatch {
    this.advance(Math.floor(this.sinceOrigin() / WINDOW_NS));

    const windows: PqTrafficWindow[] = [];
    const perTopic = TRAFFIC_BUCKETS * FIELDS;
    for (const {window, counts} of this.completed) {
      const startMonoNs = this.originMonoNs + BigInt(window) * BigInt(WINDOW_NS);
      for (const [index, topic] of this.topics.entries()) {
        const topicCounts = counts.subarray(index * perTopic, (index + 1) * perTopic);
        if (isObserved(topic) || topicCounts.some((count) => count > 0)) {
          windows.push({topic, startMonoNs, counts: Array.from(topicCounts)});
        }
      }
    }
    const batch = {windows, lostWindows: this.lostWindows};
    this.completed.length = 0;
    this.lostWindows = 0;
    return batch;
  }

  private count(topic: string, field: number, payloadBytes: number, copies: number): void {
    const topicIndex = this.topicIndexes.get(topic);
    if (topicIndex === undefined) return;

    const sinceOrigin = this.sinceOrigin();
    const window = Math.floor(sinceOrigin / WINDOW_NS);
    this.advance(window);
    const bucket = Math.floor((sinceOrigin - window * WINDOW_NS) / TRAFFIC_BUCKET_NS);
    const at = (topicIndex * TRAFFIC_BUCKETS + bucket) * FIELDS + field;
    this.current[at] += payloadBytes;
    this.current[at + 1] += copies;
  }

  private sinceOrigin(): number {
    return Number(this.now() - this.originMonoNs);
  }

  /** Closes the windows before `window`: a window nothing was counted in is one of zeros */
  private advance(window: number): void {
    const elapsed = window - this.window;
    if (elapsed <= 0) return;

    const kept = Math.min(elapsed, TRAFFIC_WINDOWS_RETAINED);
    for (let closed = window - kept; closed < window; closed++) {
      this.completed.push({
        window: closed,
        counts: closed === this.window ? this.current : new Float64Array(this.current.length),
      });
    }
    const evicted = Math.max(this.completed.length - TRAFFIC_WINDOWS_RETAINED, 0);
    this.completed.splice(0, evicted);
    this.lostWindows += elapsed - kept + evicted;

    this.current = new Float64Array(this.current.length);
    this.window = window;
  }
}
