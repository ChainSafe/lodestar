import {Mock, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {ZERO_HASH, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {bigIntToBytes} from "@lodestar/utils";
import {ENRKey, MetadataController} from "../../../../src/network/metadata.js";
import {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {SyncnetsService} from "../../../../src/network/subnets/syncnetsService.js";
import {Clock} from "../../../../src/util/clock.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";

describe("SyncnetsService", () => {
  const nodeId = bigIntToBytes(BigInt(1), 32, "be");
  const config = createBeaconConfig({ALTAIR_FORK_EPOCH: 0}, ZERO_HASH);
  const networkConfig: NetworkConfig = {nodeId, config, custodyConfig: new CustodyConfig({nodeId, config})};
  const logger = testLogger();
  const epochMs = config.SLOT_DURATION_MS * SLOTS_PER_EPOCH;

  let gossip: {subscribeTopic: Mock; unsubscribeTopic: Mock; getTopics: Mock; mesh: Map<string, Set<string>>};
  let onSetValue: Mock;
  let metadata: MetadataController;
  let service: SyncnetsService;
  let controller: AbortController;

  beforeEach(() => {
    vi.useFakeTimers({now: Date.now()});
    controller = new AbortController();
    gossip = {subscribeTopic: vi.fn(), unsubscribeTopic: vi.fn(), getTopics: vi.fn(() => []), mesh: new Map()};
    onSetValue = vi.fn();
    const clock = new Clock({genesisTime: Math.floor(Date.now() / 1000), config, signal: controller.signal});
    metadata = new MetadataController({}, {networkConfig, logger, onSetValue});
    service = new SyncnetsService(config, clock, gossip, metadata, logger, null);
  });

  afterEach(() => {
    service.close();
    controller.abort();
    vi.useRealTimers();
  });

  it("clears the syncnets bit of an expired subscription", () => {
    service.addCommitteeSubscriptions([
      {validatorIndex: 0, subnet: 3, slot: computeStartSlotAtEpoch(1), isAggregator: true},
    ]);
    expect(metadata.syncnets.get(3)).toBe(true);

    vi.advanceTimersByTime(3 * epochMs);

    expect(gossip.unsubscribeTopic).toHaveBeenCalledWith(expect.objectContaining({subnet: 3}));
    expect(metadata.syncnets.get(3)).toBe(false);
    expect(onSetValue).toHaveBeenLastCalledWith(
      ENRKey.syncnets,
      ssz.altair.SyncSubnets.serialize(ssz.altair.SyncSubnets.defaultValue())
    );
  });

  it("keeps the syncnets bit of a subscription that has not expired", () => {
    service.addCommitteeSubscriptions([
      {validatorIndex: 0, subnet: 1, slot: computeStartSlotAtEpoch(1), isAggregator: true},
      {validatorIndex: 1, subnet: 2, slot: computeStartSlotAtEpoch(10), isAggregator: true},
    ]);

    vi.advanceTimersByTime(3 * epochMs);

    expect(metadata.syncnets.get(1)).toBe(false);
    expect(metadata.syncnets.get(2)).toBe(true);
  });

  it("does not update the metadata while no subscription expires", () => {
    service.addCommitteeSubscriptions([
      {validatorIndex: 0, subnet: 3, slot: computeStartSlotAtEpoch(10), isAggregator: true},
    ]);
    const seqNumber = metadata.seqNumber;
    onSetValue.mockClear();

    vi.advanceTimersByTime(3 * epochMs);

    expect(metadata.seqNumber).toBe(seqNumber);
    expect(onSetValue).not.toHaveBeenCalled();
  });
});
