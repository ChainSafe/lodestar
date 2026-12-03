import {describe, expect, it} from "vitest";
import {PqTrafficObserver, TRAFFIC_WINDOWS_RETAINED} from "../../../../../src/chain/pq/telemetry/traffic.js";

const TOPIC = "/eth2/01020304/beacon_aggregate_and_proof/ssz_snappy";
const OTHER = "/eth2/01020304/beacon_block/ssz_snappy";
const ORIGIN = 5_000_000_000n;
const SECOND = 1_000_000_000n;
const MS = 1_000_000n;

/** Of each bucket: bytes and copies received, bytes and copies sent */
function counts(buckets: Record<number, [number, number, number, number]>): number[] {
  const all = new Array<number>(40).fill(0);
  for (const [bucket, fields] of Object.entries(buckets)) all.splice(Number(bucket) * 4, 4, ...fields);
  return all;
}

describe("PqTrafficObserver", () => {
  function getObserver(topics = [TOPIC]): {observer: PqTrafficObserver; at: (sinceOriginNs: bigint) => void} {
    let now = ORIGIN;
    const observer = new PqTrafficObserver(topics, () => now);
    return {
      observer,
      at: (sinceOriginNs) => {
        now = ORIGIN + sinceOriginNs;
      },
    };
  }

  it("counts a copy in the bucket and window of the time it is counted at", () => {
    const {observer, at} = getObserver();

    at(250n * MS);
    observer.onReceived(TOPIC, 1000);
    observer.onSent(TOPIC, 1000, 3);
    observer.onSent(TOPIC, 1000, 0);
    observer.onReceived(OTHER, 999);
    at(299n * MS);
    observer.onReceived(TOPIC, 0);
    at(SECOND - 1n);
    observer.onReceived(TOPIC, 7);
    at(SECOND);
    observer.onReceived(TOPIC, 5);

    at(1500n * MS);
    expect(observer.take(() => false)).toEqual({
      windows: [{topic: TOPIC, startMonoNs: ORIGIN, counts: counts({2: [1000, 2, 3000, 3], 9: [7, 1, 0, 0]})}],
      lostWindows: 0,
    });
    expect(observer.take(() => true)).toEqual({windows: [], lostWindows: 0});

    at(2n * SECOND);
    expect(observer.take(() => false)).toEqual({
      windows: [{topic: TOPIC, startMonoNs: ORIGIN + SECOND, counts: counts({0: [5, 1, 0, 0]})}],
      lostWindows: 0,
    });
  });

  it("gives one window a second of a topic it is given twice", () => {
    const {observer, at} = getObserver([TOPIC, OTHER, TOPIC]);

    at(250n * MS);
    observer.onReceived(TOPIC, 1000);
    at(SECOND);
    expect(observer.take(() => true)).toEqual({
      windows: [
        {topic: TOPIC, startMonoNs: ORIGIN, counts: counts({2: [1000, 1, 0, 0]})},
        {topic: OTHER, startMonoNs: ORIGIN, counts: counts({})},
      ],
      lostWindows: 0,
    });
  });

  it("gives a window without traffic as zeros, for a topic that is observed", () => {
    const {observer, at} = getObserver([TOPIC, OTHER]);

    at(1100n * MS);
    observer.onSent(OTHER, 10, 2);
    at(3200n * MS);
    const {windows, lostWindows} = observer.take((topic) => topic === TOPIC);

    expect(lostWindows).toBe(0);
    expect(windows).toEqual([
      {topic: TOPIC, startMonoNs: ORIGIN, counts: counts({})},
      {topic: TOPIC, startMonoNs: ORIGIN + SECOND, counts: counts({})},
      {topic: OTHER, startMonoNs: ORIGIN + SECOND, counts: counts({1: [0, 0, 20, 2]})},
      {topic: TOPIC, startMonoNs: ORIGIN + 2n * SECOND, counts: counts({})},
    ]);
  });

  it("loses the windows it has no room for, and says how many", () => {
    const {observer, at} = getObserver();

    // Windows 0 to 19 close at once: the last 8 are kept
    at(20n * SECOND);
    let batch = observer.take(() => true);
    expect(batch.lostWindows).toBe(20 - TRAFFIC_WINDOWS_RETAINED);
    expect(batch.windows.map((window) => window.startMonoNs)).toEqual(
      Array.from({length: TRAFFIC_WINDOWS_RETAINED}, (_, i) => ORIGIN + BigInt(12 + i) * SECOND)
    );

    // Windows 20 to 25 close, then 26 to 30: of the 11, the oldest 3 are lost, the one with traffic among them
    observer.onReceived(TOPIC, 100);
    at(26n * SECOND + 1n);
    observer.onReceived(TOPIC, 200);
    at(31n * SECOND);
    batch = observer.take(() => true);
    expect(batch.lostWindows).toBe(3);
    expect(batch.windows.map((window) => window.startMonoNs)).toEqual(
      Array.from({length: TRAFFIC_WINDOWS_RETAINED}, (_, i) => ORIGIN + BigInt(23 + i) * SECOND)
    );
    expect(batch.windows[3]).toEqual({
      topic: TOPIC,
      startMonoNs: ORIGIN + 26n * SECOND,
      counts: counts({0: [200, 1, 0, 0]}),
    });
    expect(batch.windows.filter((window) => window.counts.some((count) => count > 0))).toHaveLength(1);
  });
});
