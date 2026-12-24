import {beforeEach, describe, expect, it} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {gloas} from "@lodestar/types";
import {ProposerPreferencesPool} from "../../../../src/chain/opPools/proposerPreferencesPool.js";
import {startIsolatedTmpBeaconDb} from "../../../utils/db.js";

describe("chain / opPools / ProposerPreferencesPool", () => {
  const makePrefs = (
    proposalSlot: number,
    validatorIndex: number,
    dependentRoot: Uint8Array
  ): gloas.SignedProposerPreferences => ({
    message: {
      dependentRoot,
      proposalSlot,
      validatorIndex,
      feeRecipient: Buffer.alloc(20, 0xab),
      targetGasLimit: 30_000_000n,
    },
    signature: Buffer.alloc(96, 0),
  });

  const rootA = Buffer.alloc(32, 0xa);
  const rootB = Buffer.alloc(32, 0xb);
  const rootAHex = toHexString(rootA);
  const rootBHex = toHexString(rootB);

  let pool: ProposerPreferencesPool;
  beforeEach(() => {
    pool = new ProposerPreferencesPool();
  });

  it("returns null for missing slot", () => {
    expect(pool.get(10, rootAHex)).toBeNull();
  });

  it("returns the entry after add", () => {
    const prefs = makePrefs(10, 1, rootA);
    pool.add(prefs);
    expect(pool.get(10, rootAHex)).toBe(prefs);
  });

  it("returns null for unknown dependent_root at a known slot", () => {
    pool.add(makePrefs(10, 1, rootA));
    expect(pool.get(10, rootBHex)).toBeNull();
  });

  it("isolates entries by dependent_root at the same slot", () => {
    const a = makePrefs(10, 1, rootA);
    const b = makePrefs(10, 2, rootB);
    pool.add(a);
    pool.add(b);
    expect(pool.get(10, rootAHex)).toBe(a);
    expect(pool.get(10, rootBHex)).toBe(b);
  });

  it("getAll(slot) returns all branch entries for that slot only", () => {
    pool.add(makePrefs(10, 1, rootA));
    pool.add(makePrefs(10, 2, rootB));
    pool.add(makePrefs(11, 3, rootA));
    expect(pool.getAll(10)).toHaveLength(2);
  });

  it("getAll(slot, dependentRoot) returns the single matching entry", () => {
    const a = makePrefs(10, 1, rootA);
    pool.add(a);
    pool.add(makePrefs(10, 2, rootB));
    pool.add(makePrefs(11, 3, rootA));
    expect(pool.getAll(10, rootAHex)).toEqual([a]);
    expect(pool.getAll(10, rootBHex)).toHaveLength(1);
  });

  it("getAll(undefined, dependentRoot) filters across slots by dependent root", () => {
    pool.add(makePrefs(10, 1, rootA));
    pool.add(makePrefs(10, 2, rootB));
    pool.add(makePrefs(11, 3, rootA));
    expect(pool.getAll(undefined, rootAHex)).toHaveLength(2);
  });

  it("getAll() flattens across all slots", () => {
    pool.add(makePrefs(10, 1, rootA));
    pool.add(makePrefs(11, 2, rootA));
    pool.add(makePrefs(12, 3, rootB));
    expect(pool.getAll()).toHaveLength(3);
  });

  it("prune retains the previous slot and later, bids for the previous slot can still arrive", () => {
    pool.add(makePrefs(9, 1, rootA));
    pool.add(makePrefs(10, 2, rootA));
    pool.add(makePrefs(11, 3, rootA));
    pool.add(makePrefs(12, 4, rootA));
    pool.prune(11);
    expect(pool.get(9, rootAHex)).toBeNull();
    expect(pool.get(10, rootAHex)).not.toBeNull();
    expect(pool.get(11, rootAHex)).not.toBeNull();
    expect(pool.get(12, rootAHex)).not.toBeNull();
  });

  it("restores the preferences of upcoming slots from the db", async () => {
    const {db, close} = await startIsolatedTmpBeaconDb(config);
    try {
      pool.add(makePrefs(10, 1, rootA));
      pool.add(makePrefs(10, 2, rootB));
      pool.add(makePrefs(11, 3, rootA));
      await pool.toPersisted(db);
      expect(await db.proposerPreferences.keys()).toHaveLength(3);

      const restored = new ProposerPreferencesPool();
      await restored.fromPersisted(db, 11);
      expect(
        restored
          .getAll()
          .map((p) => [p.message.proposalSlot, p.message.validatorIndex, toHexString(p.message.dependentRoot)])
      ).toEqual([[11, 3, rootAHex]]);

      await restored.toPersisted(db);
      expect(await db.proposerPreferences.keys()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});
