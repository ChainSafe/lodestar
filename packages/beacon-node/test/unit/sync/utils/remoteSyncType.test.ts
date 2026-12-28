import {describe, expect, it} from "vitest";
import {toHexString} from "@chainsafe/ssz";
import {IForkChoice} from "@lodestar/fork-choice";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {Root, phase0} from "@lodestar/types";
import {IBeaconChain} from "../../../../src/chain/index.js";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {
  PeerSyncType,
  RangeSyncType,
  getPeerSyncType,
  getRangeSyncTarget,
  getRangeSyncType,
} from "../../../../src/sync/utils/remoteSyncType.js";

describe("network / peers / remoteSyncType", () => {
  const slotImportTolerance = 32;
  const knownRoot = Buffer.alloc(32, 1);
  const status: phase0.Status = {
    finalizedEpoch: 0,
    finalizedRoot: ZERO_HASH,
    headSlot: 0,
    headRoot: ZERO_HASH,
    forkDigest: ZERO_HASH,
  };

  describe("getPeerSyncType", () => {
    const testCases: {
      id: string;
      local: Partial<phase0.Status>;
      remote: Partial<phase0.Status>;
      blocks?: Root[];
      syncType: PeerSyncType;
    }[] = [
      {
        id: "Remote has lower finalizedEpoch",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10 - 1},
        syncType: PeerSyncType.Behind,
      },
      {
        id: "Remote has same finalizedEpoch and close head",
        local: {finalizedEpoch: 10, headSlot: 10},
        remote: {finalizedEpoch: 10, headSlot: 10 + 1},
        syncType: PeerSyncType.FullySynced,
      },
      {
        id: "Remote has same finalizedEpoch and far head",
        local: {finalizedEpoch: 10, headSlot: 10},
        remote: {finalizedEpoch: 10, headSlot: 10 + 1 + slotImportTolerance},
        syncType: PeerSyncType.Advanced,
      },
      {
        id: "Remote has same finalizedEpoch and far head with known block",
        local: {finalizedEpoch: 10, headSlot: 10},
        remote: {finalizedEpoch: 10, headSlot: 10 + 1 + slotImportTolerance, headRoot: knownRoot},
        blocks: [knownRoot],
        syncType: PeerSyncType.FullySynced,
      },
      {
        id: "Remote has higher finalizedEpoch but is close enough",
        local: {finalizedEpoch: 10, headSlot: 10},
        remote: {finalizedEpoch: 10 + 1, headSlot: 10 + 1},
        syncType: PeerSyncType.FullySynced,
      },
      {
        id: "Remote has higher finalizedEpoch",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10 + 5},
        syncType: PeerSyncType.Advanced,
      },
    ];

    for (const {id, local: localPartial, remote: remotePartial, blocks, syncType} of testCases) {
      it(id, () => {
        const local = {...status, ...localPartial};
        const remote = {...status, ...remotePartial};
        const forkChoice = getMockForkChoice(blocks || []);
        expect(getPeerSyncType(local, remote, forkChoice, slotImportTolerance)).toBe(syncType);
      });
    }
  });

  describe("getRangeSyncType", () => {
    const testCases: {
      id: string;
      local: Partial<phase0.Status>;
      remote: Partial<phase0.Status>;
      blocks?: Root[];
      syncType: RangeSyncType;
    }[] = [
      {
        id: "Remote has lower finalizedEpoch",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10 - 1},
        syncType: RangeSyncType.Head,
      },
      {
        id: "Remote has same finalizedEpoch",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10},
        syncType: RangeSyncType.Head,
      },
      {
        id: "Remote has higher finalizedEpoch",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10 + 1},
        syncType: RangeSyncType.Finalized,
      },
      {
        id: "Remote has higher finalizedEpoch with known block",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: 10 + 1, finalizedRoot: knownRoot},
        blocks: [knownRoot],
        syncType: RangeSyncType.Head,
      },
    ];

    for (const {id, local: localPartial, remote: remotePartial, blocks, syncType} of testCases) {
      it(id, () => {
        const local = {...status, ...localPartial};
        const remote = {...status, ...remotePartial};
        const forkChoice = getMockForkChoice(blocks || []);
        expect(getRangeSyncType(local, remote, forkChoice)).toBe(syncType);
      });
    }
  });

  describe("getRangeSyncTarget", () => {
    const anchorEpoch = 20;
    const testCases: {
      id: string;
      local: Partial<phase0.Status>;
      remote: Partial<phase0.Status>;
      syncType: RangeSyncType;
      startEpoch: number;
    }[] = [
      {
        id: "Finalized sync from the finalized epoch if it is after the anchor",
        local: {finalizedEpoch: anchorEpoch + 5},
        remote: {finalizedEpoch: anchorEpoch + 10},
        syncType: RangeSyncType.Finalized,
        startEpoch: anchorEpoch + 5,
      },
      {
        id: "Finalized sync from the anchor if it is not finalized",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: anchorEpoch + 10},
        syncType: RangeSyncType.Finalized,
        startEpoch: anchorEpoch,
      },
      {
        id: "Finalized sync does not start after its target",
        local: {finalizedEpoch: 10},
        remote: {finalizedEpoch: anchorEpoch - 1},
        syncType: RangeSyncType.Finalized,
        startEpoch: anchorEpoch - 1,
      },
      {
        id: "Head sync from the anchor if it is not finalized",
        local: {finalizedEpoch: 10, headSlot: (anchorEpoch + 5) * SLOTS_PER_EPOCH},
        remote: {finalizedEpoch: 10, headSlot: (anchorEpoch + 10) * SLOTS_PER_EPOCH},
        syncType: RangeSyncType.Head,
        startEpoch: anchorEpoch,
      },
    ];

    for (const {id, local: localPartial, remote: remotePartial, syncType, startEpoch} of testCases) {
      it(id, () => {
        const local = {...status, ...localPartial};
        const remote = {...status, ...remotePartial};
        const chain = {
          forkChoice: getMockForkChoice([]),
          anchorStateLatestBlockSlot: anchorEpoch * SLOTS_PER_EPOCH + 1,
        } as IBeaconChain;
        expect(getRangeSyncTarget(local, remote, chain)).toMatchObject({syncType, startEpoch});
      });
    }
  });
});

function getMockForkChoice(blocks: Root[]): IForkChoice {
  const blockSet = new Set(blocks.map((blockRoot) => toHexString(blockRoot)));
  return {
    hasBlock: (blockRoot: Root) => blockSet.has(toHexString(blockRoot)),
  } as IForkChoice;
}
