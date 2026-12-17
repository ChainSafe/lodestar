import {describe, expect, it, vi} from "vitest";
import {fromHexString} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {DataAvailabilityStatus, IBeaconStateView} from "@lodestar/state-transition";
import {Logger, toRootHex} from "@lodestar/utils";
import {ExecutionStatus, NativeForkChoice} from "../../../src/index.js";
import {getBlockRoot} from "../../utils/index.js";
import {BALANCE_INCREMENT, VALIDATOR_COUNT, genesisSlot, makeStore, toProtoBlock} from "./proposerHeadTestUtils.js";

describe("NativeForkChoice fast confirmation notify", () => {
  const genesisCheckpoint = {epoch: 0, root: fromHexString(getBlockRoot(genesisSlot))};
  const activeIndices = Uint32Array.from(Array.from({length: VALIDATOR_COUNT}, (_, i) => i));
  const balances = new Uint16Array(VALIDATOR_COUNT).fill(BALANCE_INCREMENT);
  const blockState = {
    epoch: Number.MAX_SAFE_INTEGER,
    effectiveBalanceIncrements: balances,
    getEffectiveBalanceIncrementsZeroInactive: () => balances,
    getCurrentShuffling: () => ({activeIndices}),
    getBeaconCommitteeCountPerSlot: () => 1,
    getBeaconCommittee: () => activeIndices,
  } as unknown as IBeaconStateView;

  it("keeps a throwing subscriber from failing the slot tick or a pause", () => {
    const fcStore = makeStore();
    fcStore.currentSlot = genesisSlot;
    fcStore.stateGetter = () => blockState;
    const notify = vi.fn(() => {
      throw Error("subscriber");
    });
    fcStore.notifyFastConfirmation = notify;
    const debug = vi.fn();
    const logger = {warn: vi.fn(), info: vi.fn(), verbose: vi.fn(), debug} as unknown as Logger;
    const forkChoice = new NativeForkChoice(
      config,
      fcStore,
      {
        block: toProtoBlock(genesisSlot, toRootHex(new Uint8Array(32)), false, {
          executionPayloadBlockHash: null,
          executionStatus: ExecutionStatus.PreMerge,
          dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        }),
        stateSlot: genesisSlot,
        genesisTime: 0,
        genesisValidatorsRoot: new Uint8Array(32),
        justifiedCheckpoint: genesisCheckpoint,
        finalizedCheckpoint: genesisCheckpoint,
        payloadBlockHash: null,
        bidParentBlockHash: null,
      },
      null,
      {fastConfirmation: true},
      logger
    );

    forkChoice.updateTime(genesisSlot + 1);
    forkChoice.pauseFastConfirmation();
    forkChoice.updateTime(genesisSlot + 2);

    expect(notify).toHaveBeenCalledTimes(3);
    expect(debug).toHaveBeenCalledTimes(3);
  });
});
