import {MockedObject, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ForkBoundary, createBeaconConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ZERO_HASH} from "@lodestar/state-transition";
import {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import {GossipTopic} from "../../../../src/network/gossip/index.js";
import {MetadataController} from "../../../../src/network/metadata.js";
import {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {computeNodeId} from "../../../../src/network/subnets/index.js";
import {SyncnetsService} from "../../../../src/network/subnets/syncnetsService.js";
import {Clock, IClock} from "../../../../src/util/clock.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {getValidPeerId} from "../../../utils/peer.js";

vi.mock("../../../../src/network/gossip/gossipsub.js");

describe("SyncnetsService at pq", () => {
  // Forks far enough apart that at most two fork boundaries are active at once
  const GLOAS_FORK_EPOCH = 60;
  const PQ_FORK_EPOCH = 70;
  const config = createBeaconConfig(
    {
      ALTAIR_FORK_EPOCH: 10,
      BELLATRIX_FORK_EPOCH: 20,
      CAPELLA_FORK_EPOCH: 30,
      DENEB_FORK_EPOCH: 40,
      ELECTRA_FORK_EPOCH: 50,
      FULU_FORK_EPOCH: 55,
      GLOAS_FORK_EPOCH,
      PQ_FORK_EPOCH,
    },
    ZERO_HASH
  );
  const nodeId = computeNodeId(getValidPeerId());
  const networkConfig: NetworkConfig = {nodeId, config, custodyConfig: new CustodyConfig({nodeId, config})};
  const gloasBoundary: ForkBoundary = {fork: ForkName.gloas, epoch: GLOAS_FORK_EPOCH};
  const pqBoundary: ForkBoundary = {fork: ForkName.pq, epoch: PQ_FORK_EPOCH};
  const subnets = [0, 3];
  const logger = testLogger();

  let service: SyncnetsService;
  let gossipStub: MockedObject<Eth2Gossipsub>;
  let clock: IClock;

  const advanceToEpoch = (epoch: number): void => {
    vi.advanceTimersByTime(config.SLOT_DURATION_MS * SLOTS_PER_EPOCH * epoch);
  };
  // Subscribe each subnet until long after the pq fork
  const subscribe = (): void => {
    const slot = (PQ_FORK_EPOCH + 100) * SLOTS_PER_EPOCH;
    service.addCommitteeSubscriptions(subnets.map((subnet) => ({validatorIndex: 0, subnet, slot, isAggregator: true})));
  };
  const subscribedBoundaries = (): ForkBoundary[] =>
    gossipStub.subscribeTopic.mock.calls.map(([topic]) => (topic as GossipTopic & {boundary: ForkBoundary}).boundary);

  beforeEach(() => {
    vi.useFakeTimers({now: Date.now()});
    gossipStub = vi.mocked(new Eth2Gossipsub({} as any, {} as any));
    vi.spyOn(gossipStub, "subscribeTopic").mockReturnValue(undefined);
    vi.spyOn(gossipStub, "unsubscribeTopic").mockReturnValue(undefined);
    clock = new Clock({genesisTime: Math.floor(Date.now() / 1000), config, signal: new AbortController().signal});
    const metadata = new MetadataController({}, {networkConfig, logger, onSetValue: () => null});
    service = new SyncnetsService(config, clock, gossipStub, metadata, logger, null);
  });

  afterEach(() => {
    service.close();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("does not move the subnets to the pq boundary", () => {
    advanceToEpoch(PQ_FORK_EPOCH - 3);
    subscribe();
    gossipStub.subscribeTopic.mockClear();

    service.subscribeSubnetsNextBoundary(pqBoundary);

    expect(gossipStub.subscribeTopic).not.toHaveBeenCalled();
  });

  it("still moves the subnets to the gloas boundary", () => {
    advanceToEpoch(GLOAS_FORK_EPOCH - 3);
    subscribe();
    gossipStub.subscribeTopic.mockClear();

    service.subscribeSubnetsNextBoundary(gloasBoundary);

    for (const subnet of subnets) {
      expect(gossipStub.subscribeTopic, `subnet ${subnet} not moved to gloas`).toHaveBeenCalledWith(
        expect.objectContaining({boundary: gloasBoundary, subnet})
      );
    }
  });

  it("subscribes a new subnet only to the gloas boundary in the pq lookahead", () => {
    // Both the gloas and the pq boundaries are active here
    advanceToEpoch(PQ_FORK_EPOCH - 1);
    subscribe();

    const boundaries = subscribedBoundaries();
    expect(boundaries).toHaveLength(subnets.length);
    for (const boundary of boundaries) {
      expect(boundary, `subscribed at the ${boundary.fork} boundary`).toEqual(gloasBoundary);
    }
  });

  it("subscribes a new subnet to no boundary after pq", () => {
    advanceToEpoch(PQ_FORK_EPOCH + 3);
    subscribe();

    expect(gossipStub.subscribeTopic).not.toHaveBeenCalled();
  });
});
