import {MockedObject, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {testLogger} from "@lodestar/logger/test-utils";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {ZERO_HASH, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {bigIntToBytes} from "@lodestar/utils";
import {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import {MetadataController} from "../../../../src/network/metadata.js";
import {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {SyncnetsService} from "../../../../src/network/subnets/syncnetsService.js";
import {Clock, IClock} from "../../../../src/util/clock.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";

vi.mock("../../../../src/network/gossip/gossipsub.js");

describe("SyncnetsService", () => {
  const nodeId = bigIntToBytes(
    BigInt("88752428858350697756262172400162263450541348766581994718383409852729519486397"),
    32,
    "be"
  );
  const config = createBeaconConfig({}, ZERO_HASH);
  const networkConfig: NetworkConfig = {
    nodeId,
    config,
    custodyConfig: new CustodyConfig({nodeId, config}),
  };

  let service: SyncnetsService;
  let gossipStub: MockedObject<Eth2Gossipsub>;
  let metadata: MetadataController;
  let clock: IClock;
  const logger = testLogger();

  beforeEach(() => {
    vi.useFakeTimers({now: Date.now()});
    gossipStub = vi.mocked(new Eth2Gossipsub({} as any, {} as any));
    vi.spyOn(gossipStub, "subscribeTopic").mockReturnValue(undefined);
    vi.spyOn(gossipStub, "unsubscribeTopic").mockReturnValue(undefined);
    clock = new Clock({
      genesisTime: Math.floor(Date.now() / 1000),
      config,
      signal: new AbortController().signal,
    });
    metadata = new MetadataController({}, {networkConfig, logger, onSetValue: () => null});
    service = new SyncnetsService(config, clock, gossipStub, metadata, logger, null);
  });

  afterEach(() => {
    service.close();
    vi.clearAllMocks();
  });

  it("clears the syncnets metadata bit when a sync committee subscription expires", () => {
    service.addCommitteeSubscriptions([
      {validatorIndex: 0, subnet: 3, slot: computeStartSlotAtEpoch(2), isAggregator: false},
    ]);
    expect(metadata.syncnets.get(3)).toBe(true);

    // Move past the expiry slot (start of epoch 2) into epoch 3
    vi.advanceTimersByTime(config.SLOT_DURATION_MS * SLOTS_PER_EPOCH * 3);

    expect(gossipStub.unsubscribeTopic).toHaveBeenCalled();
    expect(metadata.syncnets.get(3)).toBe(false);
  });

  it("keeps the syncnets metadata bit for a subscription that has not expired", () => {
    service.addCommitteeSubscriptions([
      {validatorIndex: 0, subnet: 3, slot: computeStartSlotAtEpoch(2), isAggregator: false},
      {validatorIndex: 1, subnet: 1, slot: computeStartSlotAtEpoch(10), isAggregator: false},
    ]);
    expect(metadata.syncnets.get(3)).toBe(true);
    expect(metadata.syncnets.get(1)).toBe(true);

    // Past the expiry of subnet 3 (start of epoch 2) but before subnet 1 expires
    vi.advanceTimersByTime(config.SLOT_DURATION_MS * SLOTS_PER_EPOCH * 3);

    expect(metadata.syncnets.get(3)).toBe(false);
    expect(metadata.syncnets.get(1)).toBe(true);
  });
});
