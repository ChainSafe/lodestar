import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {config as chainConfig} from "@lodestar/config/default";
import {BeaconStateView, createBeaconStateViewForHistoricalRegen} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {getHistoricalState} from "../../../../src/chain/archiveStore/historicalState/getHistoricalState.js";
import {BeaconDb} from "../../../../src/db/index.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";
import {generateState} from "../../../utils/state.js";

describe("chain / archiveStore / getHistoricalState", () => {
  const config = createBeaconConfig(chainConfig, Buffer.alloc(32, 0));
  let db: BeaconDb;
  let closeDb: () => Promise<void>;
  let stateBytes: Uint8Array;

  beforeEach(async () => {
    ({db, close: closeDb} = await startIsolatedTmpBeaconDb(chainConfig, "lodestar-historical-state-"));
    stateBytes = generateState({slot: 0}, chainConfig).serialize();
    await db.stateArchive.putBinary(0, stateBytes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  async function archiveBlockAtSlot1(proposerOffset = 0): Promise<void> {
    const state = createBeaconStateViewForHistoricalRegen({nativeStateTransition: false, config, stateBytes});
    const block = ssz.phase0.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.proposerIndex = state.getBeaconProposer(1) + proposerOffset;
    block.message.parentRoot = state.computeAnchorCheckpoint().checkpoint.root;
    await db.blockArchive.add(block);
  }

  it("replays archived blocks that extend the nearest state", async () => {
    const state = createBeaconStateViewForHistoricalRegen({nativeStateTransition: false, config, stateBytes});
    const block = ssz.phase0.SignedBeaconBlock.defaultValue();
    block.message.slot = 1;
    block.message.proposerIndex = state.getBeaconProposer(1);
    block.message.parentRoot = state.computeAnchorCheckpoint().checkpoint.root;
    await db.blockArchive.add(block);

    const bytes = await getHistoricalState(1, config, db, false);

    expect(ssz.phase0.BeaconState.deserialize(bytes).slot).toBe(1);
  });

  it("rejects archived blocks that do not extend the nearest state", async () => {
    const block = ssz.phase0.SignedBeaconBlock.defaultValue();
    block.message.slot = 64;
    block.message.parentRoot = Buffer.alloc(32, 1);
    await db.blockArchive.add(block);
    const release = vi.spyOn(BeaconStateView.prototype, "release");

    await expect(getHistoricalState(64, config, db, false)).rejects.toThrow(
      "Archived blocks do not extend nearest state slot=0 blockSlot=64"
    );

    expect(new Set(release.mock.contexts).size).toBe(1);
  });

  it("releases every state it creates after a successful replay", async () => {
    await archiveBlockAtSlot1();
    const release = vi.spyOn(BeaconStateView.prototype, "release");

    await getHistoricalState(1, config, db, false);

    expect(new Set(release.mock.contexts).size).toBe(2);
  });

  it("releases every state it creates when a block fails", async () => {
    await archiveBlockAtSlot1(1);
    const release = vi.spyOn(BeaconStateView.prototype, "release");

    await expect(getHistoricalState(1, config, db, false)).rejects.toThrow("Block proposer index does not match");

    expect(new Set(release.mock.contexts).size).toBe(1);
  });

  it("releases every state it creates when the requested slot is not reached", async () => {
    await archiveBlockAtSlot1();
    const release = vi.spyOn(BeaconStateView.prototype, "release");

    await expect(getHistoricalState(2, config, db, false)).rejects.toThrow(
      "Failed to generate historical state for slot 2"
    );

    expect(new Set(release.mock.contexts).size).toBe(2);
  });
});
