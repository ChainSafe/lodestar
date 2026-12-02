import {randomBytes} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {ssz} from "@lodestar/types";
import {expect, test, vi} from "vitest";
import type {NativeApplicationConfig} from "../src/network.js";
import type {NativeGossipMessage} from "../src/network-types.js";
import {
  type Feedback,
  applicationConfig,
  configureChain,
  exchange,
  gossipAll,
  localIntent,
  metricValue,
  startRuntime,
  waitForGossipReady,
} from "./utils/network.js";
import {incomingPair} from "./utils/network-incoming.js";
import type {NetworkTestRuntime} from "./utils/network-runtime.js";

const GLOAS_AT_GENESIS = {ELECTRA_FORK_EPOCH: 0, FULU_FORK_EPOCH: 0, GLOAS_FORK_EPOCH: 0};
const SECONDS_PER_SLOT = 12n;

function gloas(config: NativeApplicationConfig, seacast: NativeApplicationConfig["seacast"]): void {
  configureChain(config, GLOAS_AT_GENESIS);
  config.seacast = seacast;
}

/** A signed envelope of the wall slot, or of one `ahead` of it. */
function envelope(config: NativeApplicationConfig, seed: number, ahead = 0): Uint8Array {
  const value = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  const wallSlot = (BigInt(Math.floor(Date.now() / 1000)) - config.genesisTime) / SECONDS_PER_SLOT;
  value.message.payload.slotNumber = Number(wallSlot) + ahead;
  value.message.beaconBlockRoot = new Uint8Array(32).fill(seed);
  // One transaction, as the list's serialization: its offset, then its bytes.
  value.message.payload.transactions = ssz.gloas.Transactions.deserialize(
    Buffer.concat([Uint8Array.of(4, 0, 0, 0), randomBytes(60_000)])
  );
  return ssz.gloas.SignedExecutionPayloadEnvelope.serialize(value);
}

async function subscribedTopic(runtime: Pick<NetworkTestRuntime, "getGossipDiagnostics">, kind: string) {
  const {topics} = await runtime.getGossipDiagnostics();
  return topics.find((topic) => topic.subscribed && topic.topic.endsWith(`/${kind}/ssz_snappy`))?.topic;
}

/** Claims the next gossip message, answering its dependency check as the chain does for a known block. */
async function nextMessage(runtime: NetworkTestRuntime): Promise<NativeGossipMessage> {
  let feedback: Feedback[] = [];
  for (let i = 0; i < 2000; i++) {
    const {checks, gossip} = exchange(runtime, gossipAll, feedback);
    feedback = checks.map(({handle}) => ({available: true, handle, type: "classify"}));
    if (gossip?.messages.length) {
      expect(gossip.messages).toHaveLength(1);
      expect(gossip.jobs).toEqual([{grouped: false, kind: "execution_payload", length: 1, start: 0}]);
      return gossip.messages[0];
    }
    await delay(5);
  }
  throw Error("Gossip delivery deadline");
}

test("without the option a Gloas node has no segment topic, no SEACAST metrics and no block command", async () => {
  const config = applicationConfig();
  gloas(config, undefined);
  const runtime = startRuntime(config);
  try {
    await runtime.applyIntent({coreTopics: true});
    expect(runtime.limits.seacast).toBe(false);
    expect(await subscribedTopic(runtime, "execution_payload")).toBeDefined();
    expect(await subscribedTopic(runtime, "execution_payload_segment")).toBeUndefined();
    const metrics = await runtime.getMetrics();
    expect(metrics).not.toContain("seacast");
    expect(metrics).not.toContain("execution_payload_segment");
    await expect(runtime.seacastBlockInstalled(new Uint8Array(32), 1n, null)).rejects.toMatchObject({
      code: "NetworkSeacastDisabled",
    });
    await expect(runtime.seacastBlockRemoved(new Uint8Array(32))).rejects.toMatchObject({
      code: "NetworkSeacastDisabled",
    });
    const {records} = runtime.drainLogs();
    expect(records.some((record) => record.message.includes("seacast"))).toBe(false);
  } finally {
    await runtime.close();
  }
});

test("the option says at startup what it runs as, and that it is inactive where no fork has the segment topic", async () => {
  const inactive = applicationConfig();
  inactive.seacast = {devnetFirstSeenDomain: true, uplinkBps: 50e6};
  const idle = startRuntime(inactive);
  try {
    expect(idle.limits.seacast).toBe(false);
    const messages = idle.drainLogs().records.map((record) => record.message);
    expect(messages.filter((message) => message.startsWith("seacast_configured "))).toEqual([
      "seacast_configured mode=devnet_first_seen reserved_bytes=0 segment_fork_scheduled=false",
    ]);
    expect(messages).toContain("seacast_inactive reason=no_scheduled_fork_has_segment_topic");
    expect(await idle.getMetrics()).not.toContain("seacast");
  } finally {
    await idle.close();
  }

  const committed = applicationConfig();
  gloas(committed, {uplinkBps: 50e6});
  const runtime = startRuntime(committed);
  try {
    expect(runtime.limits.seacast).toBe(true);
    const records = runtime.drainLogs().records;
    const configured = records.filter((record) => record.message.startsWith("seacast_configured "));
    expect(configured).toHaveLength(1);
    expect(configured[0].level).toBe("info");
    expect(configured[0].message).toMatch(
      /^seacast_configured mode=committed reserved_bytes=[1-9]\d* segment_fork_scheduled=true$/
    );
    const unauthenticated = records.filter((record) => record.message.startsWith("seacast_unauthenticated "));
    expect(unauthenticated.map((record) => record.level)).toEqual(["warn"]);
    const reserved = Number(/reserved_bytes=(\d+)/.exec(configured[0].message)?.[1]);
    expect(metricValue(await runtime.getMetrics(), "gossipsub_seacast_reserved_bytes")).toBe(reserved);
  } finally {
    await runtime.close();
  }
});

test("at a Gloas fork a published envelope goes out as segments and reaches the receiver's host once", async () => {
  const seacast = {devnetFirstSeenDomain: true, uplinkBps: 50e6};
  const pair = await incomingPair(undefined, undefined, (left, right) => {
    gloas(left, seacast);
    gloas(right, seacast);
    right.genesisTime = left.genesisTime;
  });
  try {
    for (const [runtime, config] of [
      [pair.left, pair.leftConfig],
      [pair.right, pair.rightConfig],
    ] as const) {
      const intent = localIntent(config);
      intent.coreTopics = true;
      await runtime.applyIntent(intent);
    }
    await Promise.all([
      pair.left.addDirectPeer(pair.remote.peerId, [pair.remote.localEndpoint]),
      pair.right.addDirectPeer(pair.identity.peerId, [pair.identity.localEndpoint]),
    ]);
    expect(pair.right.limits.seacast).toBe(true);
    const whole = await subscribedTopic(pair.right, "execution_payload");
    const segments = await subscribedTopic(pair.right, "execution_payload_segment");
    if (whole === undefined || segments === undefined) throw Error("No payload topics");
    await Promise.all([
      waitForGossipReady(pair.left, [pair.remote.peerId], [whole, segments], () => pair.left.getMetrics()),
      waitForGossipReady(pair.right, [pair.identity.peerId], [whole, segments], () => pair.right.getMetrics()),
    ]);

    // The block command is taken with or without a commitment, and refuses what is no root, slot or commitment.
    const root = new Uint8Array(32).fill(9);
    await pair.right.seacastBlockInstalled(root, 100n, null);
    await pair.right.seacastBlockInstalled(root, 100n, new Uint8Array(32).fill(1));
    await pair.right.seacastBlockRemoved(root);
    await pair.right.seacastBlockRemoved(root);
    expect(() => pair.right.seacastBlockInstalled(new Uint8Array(31), 100n, null)).toThrow("InvalidNetworkBytes");
    expect(() => pair.right.seacastBlockInstalled(root, 100 as unknown as bigint, null)).toThrow(
      "InvalidNetworkInteger"
    );
    expect(() => pair.right.seacastBlockInstalled(root, 1n << 53n, null)).toThrow("InvalidNetworkInteger");
    expect(() => pair.right.seacastBlockInstalled(root, 100n, new Uint8Array(33))).toThrow("InvalidNetworkBytes");
    expect(() => pair.right.seacastBlockInstalled(root, 100n, undefined as unknown as null)).toThrow();
    expect(() => pair.right.seacastBlockRemoved(new Uint8Array(33))).toThrow("InvalidNetworkBytes");

    // Two envelopes come whole first, each also as segments: the host sees each once, from its sender.
    // The devnet domain takes two groups a slot: the third envelope is of the next.
    const sent = [envelope(pair.leftConfig, 1), envelope(pair.leftConfig, 2), envelope(pair.leftConfig, 3, 1)];
    const held: NativeGossipMessage[] = [];
    for (const [index, bytes] of sent.slice(0, 2).entries()) {
      await pair.left.publishGossip(whole, bytes, {allowZeroPeers: false});
      const message = await nextMessage(pair.right);
      expect(message.topic).toBe(whole);
      expect(message.decoded).toBe(false);
      expect(message.peerId).toBe(pair.identity.peerId);
      expect(Buffer.from(message.data)).toEqual(Buffer.from(bytes));
      held.push(message);
      await vi.waitFor(
        async () => {
          const metrics = await pair.right.getMetrics();
          expect(metricValue(metrics, 'gossipsub_seacast_groups_decoded_total{result="completed"}')).toBe(index + 1);
          expect(metricValue(metrics, 'gossipsub_seacast_bodies_total{result="duplicate"}')).toBe(index + 1);
        },
        {timeout: 10_000}
      );
    }
    const traffic = await pair.right.getMetrics();
    expect(metricValue(traffic, "gossipsub_seacast_chunks_received_total")).toBeGreaterThanOrEqual(2);
    expect(metricValue(traffic, "gossipsub_seacast_chunks_kept_total")).toBeGreaterThanOrEqual(2);
    expect(metricValue(traffic, 'gossipsub_seacast_chunks_rejected_total{reason="malformed"}')).toBe(0);
    expect(metricValue(await pair.left.getMetrics(), 'gossipsub_seacast_publishes_total{result="published"}')).toBe(2);
    expect(exchange(pair.right, gossipAll).gossip).toBeNull();

    // With two of its sender's envelopes awaiting their verdicts, a third is refused whole, and reaches the
    // host decoded from its segments: once, as nobody's.
    await pair.left.publishGossip(whole, sent[2], {allowZeroPeers: false});
    const decoded = await nextMessage(pair.right);
    expect(decoded.topic).toBe(whole);
    expect(decoded.decoded).toBe(true);
    expect(decoded.peerId).toBe(pair.remote.peerId);
    expect(decoded.connection).toEqual({generation: 0, index: 0});
    expect(decoded.endpoint).toBeNull();
    expect(Buffer.from(decoded.data)).toEqual(Buffer.from(sent[2]));
    const {messageId} = await import("../../test/interop/codec.mjs");
    expect(Buffer.from(decoded.id)).toEqual(messageId(whole, sent[2]));
    expect(metricValue(await pair.right.getMetrics(), 'gossipsub_seacast_pool_free_slots_count{class="body"}')).toBe(2);

    exchange(pair.right, gossipAll, [
      {handle: decoded.handle, type: "verdict", verdict: "accept"},
      {handle: held[0].handle, type: "verdict", verdict: "accept"},
      {handle: held[1].handle, type: "verdict", verdict: "accept"},
    ]);
    await vi.waitFor(
      async () => {
        const metrics = await pair.right.getMetrics();
        expect(metricValue(metrics, 'gossipsub_seacast_bodies_total{result="accepted"}')).toBe(1);
        expect(metricValue(metrics, 'gossipsub_seacast_bodies_total{result="duplicate"}')).toBe(2);
        expect(metricValue(metrics, 'gossipsub_seacast_bodies_total{result="rejected"}')).toBe(0);
        expect(metricValue(metrics, 'gossipsub_seacast_pool_free_slots_count{class="body"}')).toBe(3);
        expect(metricValue(metrics, "gossipsub_seacast_decode_seconds_count")).toBe(3);
        expect(metricValue(metrics, "gossipsub_seacast_cancels_outstanding_count")).toBe(0);
      },
      {timeout: 10_000}
    );
    // Nothing of the three is delivered again, whatever the sender offers of them after.
    await delay(1500);
    expect(exchange(pair.right, gossipAll).gossip).toBeNull();
    const after = await pair.right.getMetrics();
    for (const reason of ["invalid_chunk_level1", "invalid_have_bitmap", "asked_for_claimed_chunk"])
      expect(metricValue(after, `gossipsub_seacast_penalties_total{reason="${reason}"}`)).toBe(0);
    expect(metricValue(after, "gossipsub_seacast_writes_aborted_total")).toBe(0);
  } finally {
    await Promise.allSettled([pair.left.stop(), pair.right.close()]);
  }
});
